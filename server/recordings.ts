import { readOperationPolicy } from './operation-policy.js';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { identityHostname, requireIdentity, type AuthIdentity, type IdentityRole } from './auth.js';
import type { CourseDocument, CourseUnit } from './course-model.js';
import { streamPrivateFile } from './http-media.js';
import { uploadDeadline, type UploadCapacity } from './upload-capacity.js';
import { recordSensitiveAccess } from './sensitive-access.js';
import { probeMedia, MediaProbeError, type MediaProbeResult } from './media/probe.js';
import { assertStudentScope, type EducationQuery } from './permissions.js';
import { PracticeGoalError, resolveRecordingGoal } from './practice-goals.js';
import { resolveRecordingPractice } from './personal-practice.js';
import { findPracticeTemplate } from './practice-templates.js';
import { creditsForDuration } from './wallet.js';

const purpose = z.enum(['free', 'diagnostic', 'course']);
const scenario = z.enum(['one_on_one', 'executive', 'audience']);
const unitId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/);
const revisionNumber = z.number().int().min(1).max(2_147_483_647);
const contextFields = {
  purpose, enrollmentId: z.uuid().optional(), unitId: unitId.optional(), goalId: z.uuid().optional(),
  previousRecordingId: z.uuid().optional(), practiceTaskId: z.uuid().optional(),
};
const contextQuery = z.object({
  ...contextFields,
  templateKey: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/u).optional(),
  templateVersion: z.coerce.number().int().min(1).max(1000).optional(),
}).strict();
export const metadataSchema = z.object({
  ...contextFields,
  objective: z.string().trim().min(1).max(2000).optional(),
  goalRevision: revisionNumber.optional(),
  practiceTaskRevision: revisionNumber.optional(),
  scenario: scenario.optional(),
  source: z.enum(['upload', 'capture']),
}).strict();
const listQuery = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  studentId: z.uuid().optional(), purpose: purpose.optional(),
}).strict();
type UploadMetadata = z.infer<typeof metadataSchema>;
interface CaptureContext {
  constraints: { maximumBytes: number; maximumSeconds: number; acceptedMedia: ('audio' | 'video')[] };
  scenario: z.infer<typeof scenario>;
  unit: { id: string; title: string } | null;
  enrollmentId: string | null;
  versionId: string | null;
  defaultObjective: string;
  goal: { id: string; revision: number; objective: string } | null;
  practice: Awaited<ReturnType<typeof resolveRecordingPractice>>;
  templateKey: string | null;
}
export interface StoredRecording {
  id: string; org_id: string; student_id: string; object_key: string; filename: string;
  mime_type: string; byte_length: string; duration_us: string; has_audio: boolean; has_video: boolean;
  container: 'mp4' | 'webm' | 'wav' | 'mp3'; probe: MediaProbeResult;
  objective: string; purpose: 'free' | 'diagnostic' | 'course'; enrollment_id: string | null;
  version_id: string | null; unit_id: string | null; scenario: z.infer<typeof scenario>;
  maximum_seconds: number; source: 'upload' | 'capture'; created_at: Date; media_retired_at: Date | null;
  object_version_id?: string | null;
}
export class RecordingError extends Error {
  constructor(public readonly statusCode: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422, message: string) {
    super(message); this.name = 'RecordingError';
  }
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new RecordingError(400, 'Confira o objetivo, a atividade e os campos da gravação.');
  return result.data;
}
function recordingId(request: FastifyRequest): string {
  return parse(z.object({ id: z.uuid() }).strict(), request.params).id;
}
export function publicRecording(row: StoredRecording) {
  return {
    id: row.id, studentId: row.student_id, filename: row.filename, mimeType: row.mime_type,
    byteLength: Number(row.byte_length), durationMicroseconds: Number(row.duration_us),
    hasAudio: row.has_audio, hasVideo: row.has_video, objective: row.objective, purpose: row.purpose,
    enrollmentId: row.enrollment_id, versionId: row.version_id, unitId: row.unit_id,
    scenario: row.scenario, maximumSeconds: row.maximum_seconds, source: row.source, createdAt: row.created_at,
    estimatedCredits: creditsForDuration(Number(row.duration_us)), mediaAvailable: !row.media_retired_at,
  };
}

/** Internal lookup: callers must authorize the student's current scope separately. */
export async function loadRecording(client: EducationQuery, orgId: string, id: string): Promise<StoredRecording> {
  const row = (await client.query<StoredRecording>('SELECT * FROM recordings WHERE org_id=$1 AND id=$2', [orgId, id])).rows[0];
  if (!row) throw new RecordingError(404, 'Gravação não encontrada.');
  return row;
}
/** Same scope as reports and mentoring; transfer immediately revokes the former school/teacher. */
export async function requireRecordingScope(request: FastifyRequest, id: string) {
  const actor = await requireIdentity(request, ['student', 'teacher', 'school', 'org_admin']);
  const recording = await loadRecording(request.server.db, actor.org.id, id);
  await assertStudentScope(request.server.db, actor, recording.student_id);
  return { actor, recording };
}

async function captureContext(
  client: EducationQuery, actor: AuthIdentity,
  input: z.infer<typeof contextQuery> & { goalRevision?: number; practiceTaskRevision?: number }, lockContext = false,
): Promise<CaptureContext> {
  const { config } = await readOperationPolicy(client, actor.org.id);
  const maximumBytes = config.maxRecordingBytes;
  const org = (await client.query<{ settings: Record<string, unknown> }>('SELECT settings FROM orgs WHERE id=$1', [actor.org.id])).rows[0];
  if (input.purpose === 'diagnostic' && org?.settings.diagnosticEnabled === false) {
    throw new RecordingError(403, 'O diagnóstico está desativado nesta organização.');
  }
  const practice = await resolveRecordingPractice(client, actor, input, lockContext);
  const goalId = input.goalId ?? practice.task?.goalId ?? practice.previous?.goalId ?? undefined;
  const goal = await resolveRecordingGoal(client, actor, { ...input, goalId }, lockContext).catch((error: unknown) => {
    if (input.goalId || input.goalRevision !== undefined || !goalId
      || !(error instanceof PracticeGoalError) || ![404, 409].includes(error.statusCode)) throw error;
    // The recording remains repeatable if its old goal is no longer ready.
    return null;
  });
  const template = captureTemplate(actor, input);
  if (input.purpose !== 'course') {
    if (input.enrollmentId || input.unitId) throw new RecordingError(400, 'Uma gravação livre ou diagnóstica não recebe atividade de curso.');
    const sameGoalRevision = !goal || (goal.id === practice.previous?.goalId && goal.revision === practice.previous.goalRevision);
    const previousObjective = sameGoalRevision ? practice.previous?.objective : null;
    return {
      constraints: { maximumBytes, maximumSeconds: input.purpose === 'diagnostic' ? 30 : 300, acceptedMedia: ['audio', 'video'] },
      scenario: practice.previous?.scenario ?? template?.suggestedScenario ?? 'one_on_one',
      unit: null, enrollmentId: null, versionId: null,
      defaultObjective: previousObjective ?? goal?.objective ?? practice.task?.title
        ?? template?.suggestedObjective ?? (input.purpose === 'diagnostic' ? 'Avaliar minha comunicação inicial.' : ''),
      goal, practice, templateKey: template?.key ?? null,
    };
  }
  if (!input.enrollmentId || !input.unitId) throw new RecordingError(400, 'Selecione a matrícula e a unidade do curso.');
  if (org?.settings.coursesEnabled === false) throw new RecordingError(403, 'As atividades de curso estão desativadas nesta organização.');
  const enrolled = (await client.query<{ id: string; version_id: string; document: CourseDocument }>(
    `SELECT e.id,e.version_id,v.document FROM course_enrollments e
     JOIN course_versions v ON v.id=e.version_id AND v.org_id=e.org_id
     WHERE e.org_id=$1 AND e.student_id=$2 AND e.id=$3 AND e.status IN ('active','completed')`,
    [actor.org.id, actor.user.id, input.enrollmentId],
  )).rows[0];
  if (!enrolled) throw new RecordingError(404, 'Matrícula disponível não encontrada.');
  const unit: CourseUnit | undefined = enrolled.document.modules.flatMap(module => module.units).find(unit => unit.id === input.unitId);
  if (!unit) throw new RecordingError(404, 'Unidade não encontrada na sua versão do curso.');
  return {
    constraints: { maximumBytes, maximumSeconds: unit.activity.maximumSeconds, acceptedMedia: unit.activity.acceptedMedia },
    scenario: unit.activity.scenario, unit: { id: unit.id, title: unit.title },
    enrollmentId: enrolled.id, versionId: enrolled.version_id, defaultObjective: unit.instructionMarkdown.slice(0, 2000),
    goal: null, practice, templateKey: null,
  };
}

function captureTemplate(actor: AuthIdentity, { templateKey, templateVersion, purpose }: z.infer<typeof contextQuery>) {
  if (templateKey === undefined && templateVersion === undefined) return null;
  if (templateKey === undefined || templateVersion === undefined || purpose !== 'free') {
    throw new RecordingError(400, 'Selecione um modelo válido para a prática livre.');
  }
  if (actor.org.kind !== 'matraca') throw new RecordingError(403, 'Os modelos são da jornada avulsa do Matraca.');
  const template = findPracticeTemplate(templateKey, templateVersion);
  if (!template) throw new RecordingError(404, 'Modelo de prática não encontrado.');
  return template;
}

export async function revalidateUploader(client: PoolClient, request: FastifyRequest, actor: AuthIdentity): Promise<AuthIdentity> {
  const row = (await client.query<{ roles: IdentityRole[] }>(
    `SELECT u.roles FROM sessions s JOIN users u ON u.id=s.user_id AND u.org_id=s.org_id
     JOIN orgs o ON o.id=s.org_id JOIN domains d ON d.hostname=s.hostname AND d.org_id=s.org_id
     WHERE s.token_hash=$1 AND s.hostname=$2 AND s.org_id=$3 AND s.user_id=$4
       AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
       AND u.status='active' AND u.archived_at IS NULL AND o.status='active'
       AND u.privacy_erasure_started_at IS NULL AND o.privacy_erasure_started_at IS NULL FOR SHARE OF u,o`,
    [createHash('sha256').update(request.cookies.matraca_session ?? '').digest('hex'), identityHostname(request), actor.org.id, actor.user.id],
  )).rows[0];
  if (!row) throw new RecordingError(401, 'A sessão foi encerrada durante o envio.');
  if (!row.roles.includes('student') || row.roles.includes('operator')) throw new RecordingError(403, 'Somente o aluno pode enviar sua gravação.');
  return { ...actor, user: { ...actor.user, roles: row.roles } };
}
function validateProbe(media: MediaProbeResult, context: CaptureContext): void {
  if (media.durationMicroseconds > context.constraints.maximumSeconds * 1_000_000) {
    throw new RecordingError(422, `A gravação ultrapassa o limite de ${context.constraints.maximumSeconds} segundos desta atividade.`);
  }
  const modality = media.hasVideo ? 'video' : 'audio';
  if (!context.constraints.acceptedMedia.includes(modality)) throw new RecordingError(415, 'Esta atividade não aceita o tipo de mídia enviado.');
}
export function cleanFilename(value: string): string {
  return [...value].map(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || '/\\'.includes(character) ? '_' : character).slice(0, 180).join('') || 'gravacao';
}

interface RecordingLimits { maximumBytes: number; maximumSeconds: number }

export async function prepareRecordingUpload(
  client: EducationQuery, actor: AuthIdentity, metadata: UploadMetadata, limits?: RecordingLimits,
) {
  const initial = await captureContext(client, actor, metadata);
  if (initial.goal && metadata.goalRevision === undefined) {
    throw new RecordingError(400, 'Atualize a meta da sua gravação.');
  }
  if (initial.practice.task && metadata.practiceTaskRevision === undefined) {
    throw new RecordingError(400, 'Atualize a tarefa da sua gravação.');
  }
  if (metadata.purpose === 'free' && !metadata.objective && !initial.defaultObjective) throw new RecordingError(400, 'Descreva o objetivo da sua gravação livre.');
  return { ...initial, constraints: boundConstraints(initial.constraints, limits) };
}

function boundConstraints(constraints: CaptureContext['constraints'], limits?: RecordingLimits) {
  return {
    ...constraints,
    maximumBytes: Math.min(constraints.maximumBytes, limits?.maximumBytes ?? Infinity),
    maximumSeconds: Math.min(constraints.maximumSeconds, limits?.maximumSeconds ?? Infinity),
  };
}

export async function persistRecordingUpload(
  client: PoolClient, request: FastifyRequest, actor: AuthIdentity, input: UploadMetadata, before: CaptureContext,
  file: RecordingObject,
) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))', [actor.org.id]);
  const authorized = await revalidateUploader(client, request, actor);
  return insertValidatedRecording(client, request.server.uploads, authorized, input, before, file);
}

interface RecordingObject {
  id: string; key: string; filename: string; media: MediaProbeResult; signal: AbortSignal;
  version?: string; checksum?: string;
}

/** Caller holds the organization lock and has revalidated the originating student session. */
export async function insertValidatedRecording(
  client: PoolClient, uploads: UploadCapacity, actor: AuthIdentity, input: UploadMetadata, before: CaptureContext,
  { id, key, filename, media, signal, version, checksum }: RecordingObject,
) {
  const context = await captureContext(client, actor, input, true);
  if (context.goal?.id !== before.goal?.id || context.goal?.revision !== before.goal?.revision) {
    throw new RecordingError(409, 'A meta desta prática mudou durante o envio. Confira o objetivo e tente novamente.');
  }
  const objective = input.objective ?? context.defaultObjective;
  if (input.purpose === 'free' && !objective) {
    throw new RecordingError(409, 'A prática anterior mudou durante o envio. Informe o objetivo da nova tentativa.');
  }
  const constraints = boundConstraints(context.constraints, before.constraints);
  if (media.byteLength > constraints.maximumBytes) throw new RecordingError(413, 'O arquivo excede o limite de tamanho desta organização.');
  validateProbe(media, { ...context, constraints });
  if (signal.aborted) throw new RecordingError(400, 'O envio foi interrompido.');
  const result = await client.query<StoredRecording>(
    `INSERT INTO recordings(id,org_id,student_id,object_key,filename,mime_type,byte_length,duration_us,
     has_audio,has_video,container,probe,objective,purpose,enrollment_id,version_id,unit_id,scenario,maximum_seconds,source,
     goal_id,goal_revision,previous_recording_id,practice_task_id,practice_task_revision,object_version_id,object_checksum)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27) RETURNING *`,
    [id, actor.org.id, actor.user.id, key, filename, media.mimeType, media.byteLength, media.durationMicroseconds,
      media.hasAudio, media.hasVideo, media.container, media, objective, input.purpose,
      context.enrollmentId, context.versionId, context.unit?.id ?? null, input.purpose === 'course' ? context.scenario : input.scenario ?? context.scenario,
      constraints.maximumSeconds, input.source, context.goal?.id ?? null, context.goal?.revision ?? null,
      context.practice.previousRecordingId, context.practice.task?.id ?? null, context.practice.task?.revision ?? null, version ?? null, checksum ?? null],
  );
  await client.query('INSERT INTO audit_events(org_id,actor_user_id,event_type,metadata) VALUES($1,$2,$3,$4)',
    [actor.org.id, actor.user.id, 'recording_uploaded', { recordingId: id, purpose: input.purpose }]);
  await uploads.commit(client, [key]);
  return result.rows[0];
}

export function recordingUploadError(error: unknown): unknown {
  if (error instanceof MediaProbeError) {
    if (error.code === 'UNSUPPORTED_MEDIA') return new RecordingError(415, 'Envie uma gravação MP4, WebM, WAV ou MP3 válida.');
    if (error.code === 'LIMIT_EXCEEDED') return new RecordingError(422, 'A gravação ultrapassa os limites de duração ou complexidade da atividade.');
    return new RecordingError(400, error.code === 'ABORTED' ? 'O envio foi interrompido ou excedeu o tempo de validação.' : 'A gravação está incompleta ou não pode ser lida.');
  }
  return error;
}

type CaptureOptions = RecordingLimits & {
  partBytes: number;
  mediaUrl?: (recording: StoredRecording, head: boolean) => Promise<string>;
};

export async function registerRecordings(app: FastifyInstance, limits?: CaptureOptions): Promise<void> {
  app.get('/api/recordings/options', async request => {
    const actor = await requireIdentity(request, ['student']);
    const context = await captureContext(app.db, actor, parse(contextQuery, request.query));
    const { previousRecordingId, task } = context.practice;
    const linked = Boolean(previousRecordingId || task);
    return {
      constraints: boundConstraints(context.constraints, limits),
      scenario: context.scenario, unit: context.unit,
      ...(limits ? { upload: { partBytes: limits.partBytes, ...(limits.mediaUrl ? { transport: 's3' } : {}) } } : {}),
      ...(context.goal ? { goal: context.goal } : {}),
      ...(linked ? { practice: { previousRecordingId, task } } : {}),
      ...(linked || context.templateKey ? { suggestedObjective: context.defaultObjective } : {}),
    };
  });

  app.post('/api/recordings', async (request, reply) => {
    const actor = await requireIdentity(request, ['student']);
    const { config } = await readOperationPolicy(app.db, actor.org.id);
    const maximumBytes = Math.min(config.maxRecordingBytes, limits?.maximumBytes ?? Infinity);
    const id = randomUUID(), key = `recordings/${actor.org.id}/${actor.user.id}/${id}`;
    await app.uploads.reserve({ orgId: actor.org.id, actorId: actor.user.id }, [{ key, bytes: maximumBytes }]);
    const upload = uploadDeadline(request, reply);
    let metadata: UploadMetadata | undefined, initial: CaptureContext | undefined;
    let filename = '', uploaded = false;
    try {
      for await (const part of request.parts({ limits: { fileSize: maximumBytes, fieldSize: 16_384, files: 1, fields: 1, parts: 2 } })) {
        if (part.type === 'field') {
          if (part.fieldname !== 'metadata' || metadata || uploaded || part.valueTruncated || typeof part.value !== 'string') {
            throw new RecordingError(400, 'Envie os dados da gravação antes do arquivo.');
          }
          let value: unknown;
          try { value = JSON.parse(part.value); } catch { throw new RecordingError(400, 'Dados da gravação inválidos.'); }
          metadata = parse(metadataSchema, value);
          initial = await prepareRecordingUpload(app.db, actor, metadata, limits);
          continue;
        }
        if (part.fieldname !== 'file' || !metadata || !initial || uploaded) throw new RecordingError(400, 'Envie metadata e depois um único arquivo file.');
        filename = cleanFilename(part.filename);
        const information = await app.storage.put(key, part.file, { bytes: maximumBytes, signal: upload.signal });
        uploaded = true;
        if (part.file.truncated || information.size > maximumBytes) throw new RecordingError(413, 'O arquivo excede o limite de tamanho desta organização.');
        if (!information.size) throw new RecordingError(400, 'O arquivo está vazio.');
      }
      upload.received();
      if (!uploaded || !metadata || !initial) throw new RecordingError(400, 'Selecione uma gravação para enviar.');
      const media = await probeMedia(app.storage.path(key), {
        maxBytes: maximumBytes, maxDurationSeconds: initial.constraints.maximumSeconds,
        maxPackets: 1_000_000, signal: upload.signal,
      });
      validateProbe(media, initial);
      const input = metadata, before = initial;
      const recording = await app.db.transaction(client =>
        persistRecordingUpload(client, request, actor, input, before, { id, key, filename, media, signal: upload.signal }));
      return reply.code(201).send({ recording: publicRecording(recording) });
    } catch (error) {
      if (upload.signal.aborted) throw new RecordingError(400, 'O envio foi interrompido ou excedeu o tempo de validação.');
      throw recordingUploadError(error);
    } finally {
      upload.close();
      await app.uploads.reconcile([key]).catch(() => {});
    }
  });

  app.get('/api/recordings', async request => {
    const actor = await requireIdentity(request, ['student', 'teacher', 'school', 'org_admin']);
    const query = parse(listQuery, request.query);
    if (!query.studentId && !actor.user.roles.includes('student')) throw new RecordingError(400, 'Selecione o aluno para consultar suas gravações.');
    const studentId = query.studentId ?? actor.user.id;
    await assertStudentScope(app.db, actor, studentId);
    const values: unknown[] = [actor.org.id, studentId, query.purpose ?? null];
    const where = 'org_id=$1 AND student_id=$2 AND ($3::text IS NULL OR purpose=$3)';
    const total = (await app.db.query<{ total: number }>(`SELECT count(*)::integer AS total FROM recordings WHERE ${where}`, values)).rows[0].total;
    const items = await app.db.query<StoredRecording>(`SELECT * FROM recordings WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT $4 OFFSET $5`,
      [...values, query.pageSize, (query.page - 1) * query.pageSize]);
    return { items: items.rows.map(publicRecording), total, page: query.page, pageSize: query.pageSize };
  });
  app.get('/api/recordings/:id', async request => {
    const { recording } = await requireRecordingScope(request, recordingId(request));
    return { recording: publicRecording(recording) };
  });
  app.get('/api/recordings/:id/media', async (request, reply) => {
    const id = recordingId(request);
    const actor = await requireIdentity(request, ['student', 'teacher', 'school', 'org_admin']);
    let recording: StoredRecording;
    try {
      recording = await loadRecording(app.db, actor.org.id, id);
      await assertStudentScope(app.db, actor, recording.student_id);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 403) await recordSensitiveAccess(app.db, actor, 'recording_media', id, 'denied', 'scope_denied');
      if (status === 404) await recordSensitiveAccess(app.db, actor, 'recording_media', null, 'denied', 'not_found');
      throw error;
    }
    if (recording.media_retired_at) {
      await recordSensitiveAccess(app.db, actor, 'recording_media', id, 'unavailable', 'retention');
      throw new RecordingError(404, 'A mídia foi removida pela política de retenção.');
    }
    if (limits?.mediaUrl) {
      const location = await limits.mediaUrl(recording, request.method === 'HEAD');
      await recordSensitiveAccess(app.db, actor, 'recording_media', id, 'allowed');
      return reply.header('Referrer-Policy', 'no-referrer').redirect(location);
    }
    const available = await app.storage.info(recording.object_key).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!available?.isFile()) {
      await recordSensitiveAccess(app.db, actor, 'recording_media', id, 'unavailable', 'not_found');
      throw new RecordingError(404, 'A mídia está indisponível.');
    }
    await recordSensitiveAccess(app.db, actor, 'recording_media', id, 'allowed');
    return streamPrivateFile(request, reply, app.storage, {
      key: recording.object_key, size: Number(recording.byte_length), mimeType: recording.mime_type, filename: recording.filename,
    });
  });
}
