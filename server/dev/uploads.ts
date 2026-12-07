import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { identityHostname, requireIdentity, type AuthIdentity, type IdentityOrg, type IdentityRole } from '../auth.js';
import type { Database } from '../db.js';
import type { MediaProbeResult } from '../media/probe.js';
import {
  insertValidatedRecording, loadRecording, metadataSchema, prepareRecordingUpload, publicRecording, RecordingError, revalidateUploader,
} from '../recordings.js';
import { recordingUploadFingerprint, recordingUploadLimits, recordingUploadManifest } from '../recording-uploads.js';
import { UploadCapacity } from '../upload-capacity.js';
import type { DevStorage, VersionedRecording } from './storage.js';

const path = '/api/recordings/uploads';
const idInput = z.object({ id: z.uuid() }).strict();
const partInput = idInput.extend({ part: z.coerce.number().int().min(1).max(13) });
const validationInput = z.object({
  hostname: z.string().max(80), sessionId: z.uuid(), filename: z.string().min(1).max(360), metadata: metadataSchema,
}).strict();
type ValidationContext = z.infer<typeof validationInput>;
type Storage = Pick<DevStorage, 'begin' | 'parts' | 'signPart' | 'finish' | 'abort' | 'remove' | 'dispatch' | 'purgeRecording'>;

interface Intent {
  id: string; org_id: string; student_id: string; object_key: string; multipart_id: string;
  byte_length: number; part_hashes: string[]; fingerprint: string; active: boolean; expires_at: Date;
  status: 'uploading' | 'validating' | 'complete' | 'cancelled' | 'failed';
  object_version_id: string | null; object_checksum: string | null; validation_context: unknown;
}

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new RecordingError(400, 'Confira os dados do envio.');
  return result.data;
}

function manifest(row: Intent) {
  return { key: row.object_key, bytes: row.byte_length, hashes: row.part_hashes };
}

function object(row: Intent): VersionedRecording {
  if (!row.object_version_id || !row.object_checksum) throw new RecordingError(409, 'O objeto ainda está em preparação.');
  return { key: row.object_key, version: row.object_version_id, bytes: row.byte_length, checksum: row.object_checksum };
}

async function find(client: PoolClient, actor: AuthIdentity, id: string) {
  const { rows } = await client.query<Intent>(`SELECT *,expires_at>clock_timestamp() AS active FROM recording_uploads
    WHERE id=$1 AND org_id=$2 AND student_id=$3 AND multipart_id IS NOT NULL FOR UPDATE`, [id, actor.org.id, actor.user.id]);
  if (!rows[0]) throw new RecordingError(404, 'Envio não encontrado.');
  return rows[0];
}

function status(row: Intent) {
  return row.active || ['failed', 'cancelled'].includes(row.status) ? row.status : 'expired';
}

async function receipt(storage: Storage, row: Intent) {
  const state = status(row);
  const parts = state === 'uploading' ? await storage.parts(manifest(row), row.multipart_id) : [];
  return { id: row.id, status: state, expiresAt: row.expires_at, receivedParts: parts.map(part => part.PartNumber) };
}

async function originatingSession(client: PoolClient, request: FastifyRequest, actor: AuthIdentity) {
  const hostname = identityHostname(request);
  if (!hostname) throw new RecordingError(401, 'Sessão inválida.');
  const token = createHash('sha256').update(request.cookies.matraca_session ?? '').digest('hex');
  const row = (await client.query<{ id: string }>(`SELECT id FROM sessions WHERE token_hash=$1 AND hostname=$2
    AND org_id=$3 AND user_id=$4 AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE`,
  [token, hostname, actor.org.id, actor.user.id])).rows[0];
  if (!row) throw new RecordingError(401, 'A sessão foi encerrada durante o envio.');
  return { hostname, sessionId: row.id };
}

/** Clean expired reservations during activity so an idle Aurora can pause. */
export async function reconcileDevUploads(
  db: Database, storage: Pick<DevStorage, 'abort' | 'purgeRecording'>, actor: AuthIdentity,
) {
  await db.transaction(async client => {
    const expired = (await client.query<Intent>(`SELECT u.id,u.object_key,u.multipart_id FROM recording_uploads u
      JOIN upload_reservations q ON q.object_key=u.object_key
      WHERE u.multipart_id IS NOT NULL AND u.status<>'complete' AND q.expires_at<=clock_timestamp()
      ORDER BY (u.org_id=$1 AND u.student_id=$2) DESC,(u.org_id=$1) DESC,q.expires_at
      LIMIT 8 FOR UPDATE OF u,q SKIP LOCKED`, [actor.org.id, actor.user.id])).rows;
    for (const row of expired) {
      await storage.abort(row.object_key, row.multipart_id);
      await storage.purgeRecording(row.object_key);
      await client.query('DELETE FROM upload_reservations WHERE object_key=$1', [row.object_key]);
      await client.query(`UPDATE recording_uploads SET validation_context=NULL,object_version_id=NULL,object_checksum=NULL,
        parts_removed_at=clock_timestamp() WHERE id=$1`, [row.id]);
    }
    await client.query(`DELETE FROM recording_uploads WHERE id IN (
      SELECT u.id FROM recording_uploads u
      WHERE u.multipart_id IS NOT NULL AND u.expires_at<=clock_timestamp()-interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM upload_reservations q WHERE q.object_key=u.object_key)
      ORDER BY u.expires_at LIMIT 50 FOR UPDATE SKIP LOCKED
    )`);
    await client.query(`DELETE FROM upload_admissions WHERE id IN (
      SELECT id FROM upload_admissions WHERE admitted_at<=clock_timestamp()-interval '1 day'
      ORDER BY admitted_at LIMIT 100 FOR UPDATE SKIP LOCKED
    )`);
  });
}

export async function registerDevUploads(app: FastifyInstance, storage: Storage) {
  app.post(path, async (request, reply) => {
    const actor = await requireIdentity(request, ['student']);
    const body = parse(recordingUploadManifest, request.body);
    await reconcileDevUploads(app.db, storage, actor);
    const { row, created } = await app.db.transaction(async client => {
      const orgId = actor.org.id, studentId = actor.user.id;
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,42))', [`${orgId}/${studentId}/${body.clientKey}`]);
      const authorized = await revalidateUploader(client, request, actor);
      const { rows } = await client.query<Intent>(`SELECT *,expires_at>clock_timestamp() AS active FROM recording_uploads
        WHERE org_id=$1 AND student_id=$2 AND client_key=$3`, [orgId, studentId, body.clientKey]);
      const first = rows[0], fingerprint = recordingUploadFingerprint(body);
      if (first) {
        if (!first.multipart_id || first.fingerprint !== fingerprint) throw new RecordingError(409, 'Inicie um novo envio para o arquivo selecionado.');
        return { row: first, created: false };
      }
      const context = await prepareRecordingUpload(client, authorized, body.metadata, recordingUploadLimits);
      if (body.bytes > context.constraints.maximumBytes) throw new RecordingError(413, 'O arquivo excede o limite desta atividade.');
      const id = randomUUID(), key = `recordings/${orgId}/${studentId}/${id}`;
      await app.uploads.reserveWithinTransaction(client, { orgId, actorId: studentId }, [{ key, bytes: body.bytes }], 1800);
      const multipart = await storage.begin(key);
      const result = await client.query<Intent>(`INSERT INTO recording_uploads
        (id,org_id,student_id,client_key,object_key,byte_length,part_hashes,fingerprint,multipart_id,expires_at)
        SELECT $1,$2,$3,$4,object_key,$6,$7,$8,$9,expires_at FROM upload_reservations WHERE object_key=$5
        RETURNING *,true AS active`, [id, orgId, studentId, body.clientKey, key, body.bytes, body.partHashes, fingerprint, multipart]);
      return { row: result.rows[0], created: true };
    });
    return reply.code(created ? 201 : 200).send(await receipt(storage, row));
  });

  app.get(`${path}/:id`, async request => {
    const actor = await requireIdentity(request, ['student']);
    const { id } = parse(idInput, request.params);
    return app.db.transaction(async client => receipt(storage, await find(client, actor, id)));
  });

  app.post(`${path}/:id/parts/:part`, async request => {
    const actor = await requireIdentity(request, ['student']);
    const { id, part } = parse(partInput, request.params);
    return app.db.transaction(async client => {
      const row = await find(client, actor, id);
      if (status(row) !== 'uploading') throw new RecordingError(409, 'Este envio foi encerrado.');
      await app.uploads.lock(client, [row.object_key]);
      await revalidateUploader(client, request, actor);
      return storage.signPart(manifest(row), row.multipart_id, part);
    });
  });

  app.post(`${path}/:id/complete`, async (request, reply) => {
    const actor = await requireIdentity(request, ['student']);
    const { id } = parse(idInput, request.params);
    const input = parse(recordingUploadManifest, request.body);
    const result = await app.db.transaction(async client => {
      const row = await find(client, actor, id);
      if (row.fingerprint !== recordingUploadFingerprint(input)) throw new RecordingError(409, 'Os dados do arquivo mudaram.');
      const state = status(row);
      if (state === 'complete') return { recording: publicRecording(await loadRecording(client, actor.org.id, id)) };
      if (state === 'validating') return { upload: { id, status: state } };
      if (state !== 'uploading') throw new RecordingError(409, 'Este envio foi encerrado.');
      await app.uploads.lock(client, [row.object_key]);
      await revalidateUploader(client, request, actor);
      const { sessionId, hostname } = await originatingSession(client, request, actor);
      const object = await storage.finish(manifest(row), row.multipart_id);
      const context: ValidationContext = { sessionId, hostname, filename: input.filename, metadata: input.metadata };
      await client.query(`UPDATE recording_uploads SET status='validating',
        object_version_id=$2,object_checksum=$3,validation_context=$4 WHERE id=$1`, [id, object.version, object.checksum, context]);
      // The command can arrive before commit. The processor retries until the row is visible.
      await storage.dispatch({ kind: 'recording', id });
      return { upload: { id, status: 'validating' } };
    });
    return reply.code('recording' in result ? 200 : 202).send(result);
  });

  app.delete(`${path}/:id`, async (request, reply) => {
    const actor = await requireIdentity(request, ['student']);
    const { id } = parse(idInput, request.params);
    await app.db.transaction(async client => {
      const row = await find(client, actor, id);
      await revalidateUploader(client, request, actor);
      if (row.status === 'complete') throw new RecordingError(409, 'Esta gravação já foi salva.');
      await storage.abort(row.object_key, row.multipart_id);
      if (row.object_version_id) await storage.remove(row.object_key, row.object_version_id);
      await client.query('DELETE FROM upload_reservations WHERE object_key=$1', [row.object_key]);
      await client.query("UPDATE recording_uploads SET status='cancelled',validation_context=NULL WHERE id=$1", [id]);
    });
    return reply.code(204).send();
  });
}

async function uploadWorkerActor(client: PoolClient, row: Intent, context: ValidationContext): Promise<AuthIdentity> {
  const found = (await client.query<{
    org: IdentityOrg; name: string; email: string; roles: IdentityRole[];
  }>(`SELECT jsonb_build_object('id',o.id,'slug',o.slug,'kind',o.kind,'name',o.name,'settings',o.settings,'branding',o.branding) AS org,
      u.name,u.email,u.roles FROM sessions s
    JOIN users u ON u.id=s.user_id AND u.org_id=s.org_id
    JOIN orgs o ON o.id=s.org_id
    JOIN domains d ON d.hostname=s.hostname AND d.org_id=s.org_id
    WHERE s.id=$1 AND s.hostname=$2 AND s.org_id=$3 AND s.user_id=$4 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      AND u.status='active' AND u.archived_at IS NULL AND o.status='active' AND o.kind IN ('matraca','partner')
      AND u.privacy_erasure_started_at IS NULL AND o.privacy_erasure_started_at IS NULL
      AND 'student'=ANY(u.roles) AND NOT ('operator'=ANY(u.roles)) FOR SHARE OF s,u,o`,
  [context.sessionId, context.hostname, row.org_id, row.student_id])).rows[0];
  if (!found) throw new RecordingError(401, 'A sessão foi encerrada durante o envio.');
  return { org: found.org, user: { id: row.student_id, orgId: row.org_id, name: found.name, email: found.email, roles: found.roles } };
}

export async function prepareDevRecording(db: Database, id: string) {
  const row = (await db.query<Intent>(`SELECT *,expires_at>clock_timestamp() AS active FROM recording_uploads
    WHERE id=$1 AND multipart_id IS NOT NULL`, [id])).rows[0];
  if (!row || row.status === 'uploading') return { status: 'pending' as const };
  if (status(row) !== 'validating') return { status: 'done' as const };
  return { status: 'ready' as const, object: object(row) };
}

export async function finishDevRecording(db: Database, id: string, media: MediaProbeResult) {
  await db.transaction(async client => {
    const row = (await client.query<Intent>(`SELECT *,expires_at>clock_timestamp() AS active FROM recording_uploads
      WHERE id=$1 AND multipart_id IS NOT NULL FOR UPDATE`, [id])).rows[0];
    if (!row || status(row) !== 'validating') return;
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))', [row.org_id]);
    const reference = object(row);
    if (reference.bytes !== media.byteLength) throw new RecordingError(422, 'O tamanho da gravação mudou.');
    const context = parse(validationInput, row.validation_context);
    const actor = await uploadWorkerActor(client, row, context);
    const before = await prepareRecordingUpload(client, actor, context.metadata, recordingUploadLimits);
    await insertValidatedRecording(client, new UploadCapacity(db, null), actor, context.metadata, before, {
      id, key: reference.key, filename: context.filename, media, signal: AbortSignal.timeout(15_000),
      version: reference.version, checksum: reference.checksum,
    });
    await client.query(`UPDATE recording_uploads SET status='complete',expires_at=clock_timestamp()+interval '1 day',
      validation_context=NULL,parts_removed_at=clock_timestamp() WHERE id=$1`, [id]);
  });
}

export async function failDevRecording(db: Database, storage: Pick<DevStorage, 'abort' | 'remove'>, id: string) {
  await db.transaction(async client => {
    const row = (await client.query<Intent>(`SELECT * FROM recording_uploads WHERE id=$1 AND multipart_id IS NOT NULL FOR UPDATE`, [id])).rows[0];
    if (!row || row.status !== 'validating') return;
    if (row.object_version_id) await storage.remove(row.object_key, row.object_version_id);
    await storage.abort(row.object_key, row.multipart_id);
    await client.query('DELETE FROM upload_reservations WHERE object_key=$1', [row.object_key]);
    await client.query("UPDATE recording_uploads SET status='failed',validation_context=NULL WHERE id=$1", [id]);
  });
}
