import { z } from 'zod';
import type { Database } from '../db.js';
import { authorizeLiveDispatch, authorizedLiveAttempt, type LiveLimits } from '../evaluation/live-policy.js';
import {
  EvaluationProviderError, MockEvaluationProvider, providerCallSchema, validateEvaluationReport, type EvaluationReport,
} from '../evaluation/provider.js';
import { cancelEvaluationInTransaction, claimEvaluationJob, runEvaluationJob, settleEvaluationJob, type EvaluationJob } from '../evaluation/worker.js';
import type { MediaProbeResult } from '../media/probe.js';
import { isMarketplaceRecordingMimeType } from '../marketplace-material-policy.js';
import { RecordingError } from '../recordings.js';
import { failDevRecording, finishDevRecording, prepareDevRecording } from './uploads.js';
import type { DevStorage, VersionedRecording } from './storage.js';

export type ActiveState = 'pending' | 'done';
type EvaluationMediaReference = VersionedRecording & { container: MediaProbeResult['container'] };
export type EvaluationStart = { status: ActiveState } | { status: 'ready'; job: EvaluationJob; media: EvaluationMediaReference };
export const errorCode = z.enum(['temporary', 'permanent', 'timeout', 'invalid', 'credentials', 'quota', 'media', 'authorization', 'budget']);

const fields = { id: z.uuid() };
const lease = { attempt: z.number().int().min(1).max(3), leaseToken: z.uuid() };
const mediaProbe = z.object({
  container: z.enum(['mp4', 'webm', 'wav', 'mp3']),
  mimeType: z.string().max(255).refine(value => isMarketplaceRecordingMimeType(value) && !/\p{Cc}/u.test(value)),
  byteLength: z.number().int().min(1).max(100 * 1024 ** 2),
  durationMicroseconds: z.number().int().min(1).max(300_000_000),
  durationSeconds: z.number().positive().max(300),
  firstTimestampMicroseconds: z.number().int(),
  hasAudio: z.boolean(),
  hasVideo: z.boolean(),
  tracks: z.array(z.object({
    type: z.enum(['audio', 'video']),
    codec: z.string().min(1).max(64),
    packetCount: z.number().int().min(1).max(1_000_000),
    firstTimestampMicroseconds: z.number().int(),
    endTimestampMicroseconds: z.number().int(),
    durationMicroseconds: z.number().int().min(1).max(300_000_000),
  }).strict()).min(1).max(8),
}).strict().refine(media => media.hasAudio || media.hasVideo);
const message = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('prepare-recording'), ...fields }).strict(),
  z.object({ operation: z.literal('finish-recording'), ...fields, media: mediaProbe }).strict(),
  z.object({ operation: z.literal('fail-recording'), ...fields }).strict(),
  z.object({ operation: z.literal('evaluate'), ...fields }).strict(),
  z.object({ operation: z.literal('mock-evaluate'), ...fields }).strict(),
  z.object({ operation: z.literal('cancel-unfinished'), ...fields }).strict(),
  z.object({ operation: z.literal('check-live'), ...fields, ...lease }).strict(),
  z.object({ operation: z.literal('authorize-live'), ...fields, ...lease, callIndex: z.number().int().min(0).max(23) }).strict(),
  z.object({ operation: z.literal('record-call'), ...fields, ...lease, call: providerCallSchema }).strict(),
  z.object({ operation: z.literal('settle-live'), ...fields, ...lease,
    result: z.union([z.object({ error: errorCode, retryable: z.boolean() }).strict(), z.object({ report: z.unknown() }).strict()]),
  }).strict(),
]);
type JobCommand = z.infer<typeof message>;
type LiveResult = EvaluationReport | EvaluationProviderError;
type Storage = Pick<DevStorage, 'abort' | 'remove'>;

async function evaluationState(db: Database, id: string) {
  return (await db.query<{ status: string; provider: EvaluationJob['provider'] }>(
    'SELECT status,provider FROM evaluation_requests WHERE id=$1', [id],
  )).rows[0];
}

const active = (status: string) => status === 'queued' || status === 'processing';

async function startEvaluation(db: Database, id: string): Promise<EvaluationStart> {
  const previous = await evaluationState(db, id);
  if (!previous) return { status: 'pending' };
  if (!active(previous.status)) return { status: 'done' };
  if (previous.provider === 'mock') {
    await runEvaluationJob(db, new MockEvaluationProvider(), { requestId: id });
    const current = await evaluationState(db, id);
    return { status: current && active(current.status) ? 'pending' : 'done' };
  }
  const job = await claimEvaluationJob(db, 'openai', 340_000, id);
  if (!job) return { status: 'pending' };
  if (job.exhausted) {
    await settleEvaluationJob(db, job, new EvaluationProviderError('timeout', false));
    return { status: 'done' };
  }
  if (!await authorizedLiveAttempt(db, id, job.attempts, job.leaseToken)) {
    await settleEvaluationJob(db, job, new EvaluationProviderError('authorization', false));
    return { status: 'done' };
  }
  const media = (await db.query<EvaluationMediaReference>(`SELECT m.object_key AS key,m.object_version_id AS version,
    m.byte_length::integer AS bytes,m.object_checksum AS checksum,m.container FROM recordings m
    WHERE id=$1 AND org_id=$2 AND student_id=$3 AND object_version_id IS NOT NULL AND media_retired_at IS NULL`,
  [job.context.recording.id, job.org_id, job.student_id])).rows[0];
  if (!media) {
    await settleEvaluationJob(db, job, new EvaluationProviderError('media', false));
    return { status: 'done' };
  }
  return { status: 'ready', job, media };
}

async function settleLive(db: Database, input: Extract<JobCommand, { operation: 'settle-live' }>) {
  const job = (await db.query<EvaluationJob>(`SELECT r.id AS request_id,r.org_id,r.student_id,r.context,r.scenario,r.provider,
    j.attempts,j.lease_token AS "leaseToken",false AS exhausted
    FROM evaluation_requests r JOIN evaluation_jobs j ON j.request_id=r.id
    WHERE r.id=$1 AND r.provider='openai' AND j.attempts=$2 AND j.lease_token=$3 AND j.state='leased'`,
  [input.id, input.attempt, input.leaseToken])).rows[0];
  if (!job) {
    const current = await evaluationState(db, input.id);
    return { status: current && active(current.status) ? 'pending' : 'done' };
  }
  let result: LiveResult;
  if ('error' in input.result) {
    result = new EvaluationProviderError(input.result.error, input.result.retryable);
  } else {
    try {
      result = validateEvaluationReport(input.result.report, job.context);
      if (result.provider !== 'openai') throw new Error('Provedor inesperado.');
    } catch {
      result = new EvaluationProviderError('invalid', false);
    }
  }
  await settleEvaluationJob(db, job, result);
  const current = await evaluationState(db, input.id);
  return { status: current && active(current.status) ? 'pending' : 'done' };
}

export async function devJobCommand(db: Database, storage: Storage, limits: LiveLimits, command: unknown) {
  const input = message.parse(command);
  switch (input.operation) {
    case 'prepare-recording': return prepareDevRecording(db, input.id);
    case 'finish-recording': {
      try { await finishDevRecording(db, input.id, input.media); }
      catch (error) {
        if (!(error instanceof RecordingError)) throw error;
        await failDevRecording(db, storage, input.id);
      }
      return { status: 'done' };
    }
    case 'fail-recording': {
      await failDevRecording(db, storage, input.id);
      return { status: 'done' };
    }
    case 'evaluate': return startEvaluation(db, input.id);
    case 'mock-evaluate': {
      const current = await evaluationState(db, input.id);
      if (!current) return { status: 'pending' };
      if (current.provider !== 'mock') throw new Error('O pedido usa outro provedor.');
      return startEvaluation(db, input.id);
    }
    case 'cancel-unfinished': {
      await db.transaction(async client => {
        const { rows } = await client.query<{ org_id: string; student_id: string }>(
          "SELECT org_id,student_id FROM evaluation_requests WHERE id=$1 AND status IN ('queued','processing')", [input.id],
        );
        if (rows[0]) await cancelEvaluationInTransaction(client, { orgId: rows[0].org_id, studentId: rows[0].student_id, requestId: input.id },
          'O processamento DEV foi interrompido.');
      });
      return { status: 'done' };
    }
    case 'check-live': return { active: Boolean(await authorizedLiveAttempt(db, input.id, input.attempt, input.leaseToken)) };
    case 'authorize-live': {
      try {
        await authorizeLiveDispatch(db, { requestId: input.id, attempt: input.attempt,
          leaseToken: input.leaseToken, callIndex: input.callIndex, instance: limits });
        return { authorized: true };
      } catch (error) {
        if (error instanceof EvaluationProviderError) return { authorized: false, error: error.code };
        throw error;
      }
    }
    case 'record-call': {
      await db.query('INSERT INTO evaluation_provider_calls(request_id,attempt,metadata) VALUES ($1,$2,$3)', [input.id, input.attempt, input.call]);
      return { recorded: true };
    }
    case 'settle-live': return settleLive(db, input);
  }
}
