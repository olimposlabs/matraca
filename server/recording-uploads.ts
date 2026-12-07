import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireIdentity, type AuthIdentity } from './auth.js';
import type { Database } from './db.js';
import type { EducationQuery } from './permissions.js';
import { probeMedia } from './media/probe.js';
import {
  cleanFilename, loadRecording, metadataSchema, persistRecordingUpload, prepareRecordingUpload,
  publicRecording, RecordingError, recordingUploadError, revalidateUploader,
} from './recordings.js';
import { uploadDeadline } from './upload-capacity.js';
import type { LocalStorage } from './storage.js';

export const recordingUploadLimits = {
  maximumBytes: 100 * 1024 ** 2,
  maximumSeconds: 300,
  partBytes: 8 * 1024 ** 2,
};
const { maximumBytes, partBytes } = recordingUploadLimits;
const maximumParts = Math.ceil(maximumBytes / partBytes);
const leaseSeconds = 1800;
const prefix = '/api/recordings/uploads';
export const recordingUploadManifest = z.object({
  clientKey: z.uuid(),
  metadata: metadataSchema,
  filename: z.string().min(1).max(1024).transform(cleanFilename),
  bytes: z.number().int().min(1).max(maximumBytes),
  partHashes: z.array(z.string().regex(/^[0-9a-f]{64}$/u)).min(1).max(maximumParts),
}).strict().refine(manifest => manifest.partHashes.length === Math.ceil(manifest.bytes / partBytes));
const idSchema = z.object({ id: z.uuid() }).strict();
const partSchema = idSchema.extend({ part: z.coerce.number().int().min(1).max(maximumParts) });
type Manifest = z.infer<typeof recordingUploadManifest>;
type Upload = {
  id: string;
  client_key: string;
  object_key: string;
  fingerprint: string;
  byte_length: number;
  part_hashes: string[];
  received_parts: number[];
  status: 'uploading' | 'validating' | 'complete' | 'cancelled' | 'failed';
  expires_at: Date;
  active: boolean;
};
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const recordingUploadFingerprint = (manifest: Manifest) => digest(JSON.stringify(manifest));

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new RecordingError(400, 'Confira os dados e os limites do envio.');
  return result.data;
}

function status(upload: Upload) {
  const expired = ['uploading', 'validating', 'complete'].includes(upload.status) && !upload.active;
  return {
    id: upload.id,
    status: expired ? 'expired' : upload.status,
    receivedParts: upload.received_parts,
    expiresAt: upload.expires_at,
  };
}

async function findUpload(query: EducationQuery, actor: AuthIdentity, id: string, lock = false) {
  const upload = (await query.query<Upload>(`SELECT *,expires_at>clock_timestamp() AS active FROM recording_uploads
    WHERE id=$1 AND org_id=$2 AND student_id=$3 ${lock ? 'FOR UPDATE' : ''}`,
  [id, actor.org.id, actor.user.id])).rows[0];
  if (!upload) throw new RecordingError(404, 'Envio não encontrado.');
  return upload;
}

function requireOpen(upload: Upload) {
  if (!upload.active || !['uploading', 'validating'].includes(upload.status)) {
    throw new RecordingError(409, 'Este envio foi encerrado. Inicie um novo envio.');
  }
}

function assertManifest(upload: Upload, manifest: Manifest) {
  if (upload.fingerprint !== recordingUploadFingerprint(manifest)) throw new RecordingError(409, 'Os dados do arquivo mudaram. Inicie um novo envio.');
}

function partKey(upload: Upload, part: number) {
  return `${upload.object_key}-parts/${part}`;
}

/** Reconcile committed objects after a process failure between commit and fragment cleanup. */
export async function reconcileRecordingUploads(app: FastifyInstance, id?: string) {
  await app.db.transaction(async client => {
    const rows = await client.query<{ id: string; object_key: string }>(`SELECT id,object_key FROM recording_uploads
      WHERE status='complete' AND parts_removed_at IS NULL ${id ? 'AND id=$1' : ''}
      ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED`, id ? [id] : []);
    for (const row of rows.rows) {
      await app.storage.removeUploadParts(row.object_key);
      await client.query('UPDATE recording_uploads SET parts_removed_at=clock_timestamp() WHERE id=$1', [row.id]);
    }
    if (id) return;
    await client.query(`DELETE FROM recording_uploads u WHERE id IN (
      SELECT id FROM recording_uploads
      WHERE expires_at<=clock_timestamp()-interval '1 day'
        AND (status<>'complete' OR parts_removed_at IS NOT NULL)
      ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
    ) AND NOT EXISTS (SELECT 1 FROM upload_reservations r WHERE r.object_key=u.object_key)`);
  });
}

/** Erase manifests after their owner is frozen. Each batch can be retried. */
export async function eraseRecordingUploads(db: Database, storage: LocalStorage, ids: string[]) {
  for (let offset = 0; offset < ids.length; offset += 100) {
    await db.transaction(async client => {
      const { rows } = await client.query<Pick<Upload, 'id' | 'object_key' | 'status'>>(
        'SELECT id,object_key,status FROM recording_uploads WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
        [ids.slice(offset, offset + 100)],
      );
      for (const row of rows) {
        // Take the same reservation lock as the expiry worker before removing bytes.
        await client.query('SELECT object_key FROM upload_reservations WHERE object_key=$1 FOR UPDATE', [row.object_key]);
        await storage.removeUploadParts(row.object_key);
        await storage.removeUploadTemporary(row.object_key);
        if (row.status !== 'complete') await storage.removeUploadObject(row.object_key);
        await client.query('DELETE FROM upload_reservations WHERE object_key=$1', [row.object_key]);
        await client.query('DELETE FROM recording_uploads WHERE id=$1', [row.id]);
      }
    });
  }
}

export async function registerRecordingUploads(app: FastifyInstance) {
  const actors = new WeakMap<FastifyRequest, AuthIdentity>();
  app.addHook('onRequest', async request => {
    const actor = await requireIdentity(request, ['student']);
    if (actor.user.roles.includes('operator')) throw new RecordingError(403, 'Somente o aluno pode enviar sua gravação.');
    actors.set(request, actor);
  });
  function actorFor(request: FastifyRequest) {
    const actor = actors.get(request);
    if (!actor) throw new RecordingError(401, 'Entre na sua conta para continuar.');
    return actor;
  }
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  app.post(prefix, async (request, reply) => {
    const actor = actorFor(request);
    const manifest = parse(recordingUploadManifest, request.body);
    const { upload, created } = await app.db.transaction(async client => {
      const { id: orgId } = actor.org;
      const { id: studentId } = actor.user;
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,42))', [`${orgId}/${studentId}/${manifest.clientKey}`]);
      const currentActor = await revalidateUploader(client, request, actor);
      const existing = (await client.query<Upload>(`SELECT *,expires_at>clock_timestamp() AS active FROM recording_uploads
        WHERE org_id=$1 AND student_id=$2 AND client_key=$3`, [orgId, studentId, manifest.clientKey])).rows[0];
      if (existing) {
        assertManifest(existing, manifest);
        return { upload: existing, created: false };
      }

      const context = await prepareRecordingUpload(client, currentActor, manifest.metadata, recordingUploadLimits);
      if (manifest.bytes > context.constraints.maximumBytes) throw new RecordingError(413, 'O arquivo excede o limite desta atividade.');
      const id = randomUUID();
      const key = `recordings/${orgId}/${studentId}/${id}`;
      // Parts and the assembled object can coexist until the recording is committed.
      await app.uploads.reserveWithinTransaction(client, { orgId, actorId: studentId }, [{ key, bytes: manifest.bytes * 2 }], leaseSeconds);
      const upload = (await client.query<Upload>(`INSERT INTO recording_uploads
        (id,org_id,student_id,client_key,object_key,fingerprint,byte_length,part_hashes,expires_at)
        SELECT $1,$2,$3,$4,object_key,$6,$7,$8,expires_at FROM upload_reservations WHERE object_key=$5
        RETURNING *,true AS active`,
      [id, orgId, studentId, manifest.clientKey, key, recordingUploadFingerprint(manifest), manifest.bytes, manifest.partHashes])).rows[0];
      return { upload, created: true };
    });
    return reply.code(created ? 201 : 200).send(status(upload));
  });

  app.get(`${prefix}/:id`, async request => {
    const { id } = parse(idSchema, request.params);
    return status(await findUpload(app.db, actorFor(request), id));
  });

  app.put(`${prefix}/:id/parts/:part`, { bodyLimit: partBytes }, async (request, reply) => {
    const actor = actorFor(request);
    const { id, part } = parse(partSchema, request.params);
    if (!Buffer.isBuffer(request.body)) throw new RecordingError(400, 'Envie os bytes da parte.');
    const contents = request.body;
    const deadline = uploadDeadline(request, reply);
    try {
      return await app.db.transaction(async client => {
        const upload = await findUpload(client, actor, id, true);
        requireOpen(upload);
        const bytes = Math.min(partBytes, upload.byte_length - (part - 1) * partBytes);
        if (bytes <= 0 || contents.byteLength !== bytes || digest(contents) !== upload.part_hashes[part - 1]) {
          throw new RecordingError(422, 'A parte não confere com o tamanho ou o checksum do arquivo.');
        }
        await app.uploads.lock(client, [upload.object_key]);
        await revalidateUploader(client, request, actor);
        if (upload.received_parts.includes(part)) return status(upload);
        await app.storage.removeUploadTemporary(partKey(upload, part));
        await app.storage.put(partKey(upload, part), Readable.from([contents]), { bytes, signal: deadline.signal });
        upload.received_parts.push(part);
        await client.query('UPDATE recording_uploads SET received_parts=$1 WHERE id=$2', [upload.received_parts, id]);
        return status(upload);
      });
    } finally {
      deadline.close();
    }
  });

  app.post(`${prefix}/:id/complete`, async (request, reply) => {
    const actor = actorFor(request);
    const { id } = parse(idSchema, request.params);
    const manifest = parse(recordingUploadManifest, request.body);
    const upload = await app.db.transaction(async client => {
      const upload = await findUpload(client, actor, id, true);
      assertManifest(upload, manifest);
      if (upload.active && upload.status === 'complete') return upload;
      requireOpen(upload);
      if (upload.received_parts.length !== manifest.partHashes.length) throw new RecordingError(409, 'Ainda há partes pendentes neste envio.');
      await client.query("UPDATE recording_uploads SET status='validating' WHERE id=$1", [id]);
      return upload;
    });
    if (upload.status === 'complete') return { recording: publicRecording(await loadRecording(app.db, actor.org.id, id)) };

    const deadline = uploadDeadline(request, reply);
    try {
      const recording = await app.db.transaction(async client => {
        const current = await findUpload(client, actor, id, true);
        if (current.active && current.status === 'complete') return loadRecording(client, actor.org.id, id);
        requireOpen(current);
        await app.uploads.lock(client, [current.object_key]);
        const context = await prepareRecordingUpload(client, actor, manifest.metadata, recordingUploadLimits);
        const key = upload.object_key;
        async function* fragments() {
          for (let part = 1; part <= manifest.partHashes.length; part++) yield* app.storage.read(partKey(upload, part));
        }
        await app.storage.removeUploadTemporary(key);
        // An interrupted validation may have assembled bytes without committing the recording.
        await app.storage.removeUploadObject(key);
        const { size } = await app.storage.put(key, Readable.from(fragments()), { bytes: manifest.bytes, signal: deadline.signal });
        if (size !== manifest.bytes) throw new RecordingError(422, 'O arquivo final ficou incompleto.');
        const media = await probeMedia(app.storage.path(key), {
          maxBytes: context.constraints.maximumBytes, maxDurationSeconds: context.constraints.maximumSeconds,
          maxPackets: 1_000_000, signal: deadline.signal,
        });
        const row = await persistRecordingUpload(client, request, actor, manifest.metadata, context,
          { id, key, filename: manifest.filename, media, signal: deadline.signal });
        await client.query(`UPDATE recording_uploads SET status='complete',expires_at=clock_timestamp()+interval '1 day'
          WHERE id=$1`, [id]);
        return row;
      });
      await reconcileRecordingUploads(app, id).catch(() => {});
      return { recording: publicRecording(recording) };
    } catch (error) {
      const failure = recordingUploadError(error);
      if (!deadline.signal.aborted && failure instanceof RecordingError && ![401, 403, 409].includes(failure.statusCode)) {
        const changed = await app.db.query("UPDATE recording_uploads SET status='failed' WHERE id=$1 AND status='validating'", [id]);
        if (changed.rowCount) await app.uploads.reconcile([upload.object_key]).catch(() => {});
      }
      throw failure;
    } finally {
      deadline.close();
    }
  });

  app.delete(`${prefix}/:id`, async (request, reply) => {
    const actor = actorFor(request);
    const { id } = parse(idSchema, request.params);
    const key = await app.db.transaction(async client => {
      const upload = await findUpload(client, actor, id, true);
      await revalidateUploader(client, request, actor);
      if (upload.status === 'complete') throw new RecordingError(409, 'Esta gravação já foi salva.');
      await client.query("UPDATE recording_uploads SET status='cancelled' WHERE id=$1", [id]);
      return upload.object_key;
    });
    await app.uploads.reconcile([key]);
    return reply.code(204).send();
  });
}
