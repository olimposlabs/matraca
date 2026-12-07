import { randomUUID } from 'node:crypto';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { OpenAIEvaluationProvider } from '../evaluation/openai.js';
import { parseMedia } from '../evaluation/openai-media.js';
import { EvaluationProviderError } from '../evaluation/provider.js';
import { evaluateWithDeadline } from '../evaluation/worker.js';
import type { MediaProbeResult } from '../media/probe.js';
import { devInvocation, makeDevStorage } from './runtime.js';
import { errorCode, type ActiveState, type EvaluationStart } from './jobs.js';
import { parseDevCommand, type DevCommand, type VersionedRecording } from './storage.js';

type RecordingTask = { status: ActiveState } | { status: 'ready'; object: VersionedRecording };
const done = { status: 'done' };

async function readOpenAIKey(secrets: SecretsManagerClient, reference: string | undefined) {
  if (!reference || !/^arn:aws:secretsmanager:us-east-1:767479119152:secret:matraca-dev-openai-[A-Za-z0-9-]+$/u.test(reference)) {
    throw new EvaluationProviderError('credentials', false);
  }
  const result = await secrets.send(new GetSecretValueCommand({ SecretId: reference }));
  const key = result.SecretString?.trim();
  if (!key || !/^sk-[A-Za-z0-9_-]{20,240}$/u.test(key)) throw new EvaluationProviderError('credentials', false);
  return key;
}

export function createDevExecution(env: NodeJS.ProcessEnv = process.env) {
  const storage = makeDevStorage(env);
  const database = devInvocation(env.MATRACA_DB_WORKER_ARN);
  const decoder = devInvocation(env.MATRACA_DECODER_ARN);
  const secrets = new SecretsManagerClient({ region: 'us-east-1', maxAttempts: 2 });

  async function validateRecording(id: string) {
    const task = await database<RecordingTask>({ operation: 'prepare-recording', id });
    if (task.status !== 'ready') return { status: task.status };
    const source = await storage.signRead(task.object.key, task.object.version, 'application/octet-stream');
    const response = await decoder<{ media?: MediaProbeResult; invalid?: boolean }>({
      action: 'probe', source, bytes: task.object.bytes,
    }, AbortSignal.timeout(85_000));
    if (response.invalid || !response.media) {
      await database({ operation: 'fail-recording', id });
    } else {
      await database({ operation: 'finish-recording', id, media: response.media });
    }
    return done;
  }

  async function evaluate(id: string) {
    const task = await database<EvaluationStart>({ operation: 'evaluate', id });
    if (task.status !== 'ready') return { status: task.status };
    const { job, media } = task;
    const identity = { id, attempt: job.attempts, leaseToken: job.leaseToken };
    const evaluateMedia = async (signal: AbortSignal) => {
      const artifact = storage.artifactKey(id, job.attempts, randomUUID());
      const recording = job.context.recording;
      try {
        const source = await storage.signRead(media.key, media.version, 'application/octet-stream');
        const destination = await storage.signArtifactWrite(artifact);
        await decoder({
          action: 'extract', source, destination, bytes: media.bytes,
          duration: recording.durationMicroseconds, container: media.container, audio: recording.hasAudio, video: recording.hasVideo,
        }, signal);
        return parseMedia(await storage.readArtifact(artifact, signal), recording.durationMicroseconds, recording.hasAudio, recording.hasVideo);
      } finally {
        await storage.removeArtifact(artifact).catch(() => {});
      }
    };

    let evaluation;
    try {
      const provider = new OpenAIEvaluationProvider({
        apiKey: await readOpenAIKey(secrets, env.MATRACA_OPENAI_SECRET_ARN),
        audioModel: env.OPENAI_AUDIO_MODEL ?? 'gpt-audio-1.5',
        reportModel: env.OPENAI_REPORT_MODEL ?? 'gpt-6-luna',
        media: (_context, signal) => evaluateMedia(signal),
        isActive: async () => (await database<{ active: boolean }>({ operation: 'check-live', ...identity })).active,
        authorize: async (_context, _attempt, _lease, callIndex) => {
          const result = await database<{ authorized: boolean; error?: unknown }>({ operation: 'authorize-live', ...identity, callIndex });
          if (!result.authorized) throw new EvaluationProviderError(errorCode.safeParse(result.error).data ?? 'authorization', false);
        },
        recordCall: async (_context, _attempt, call) => { await database({ operation: 'record-call', ...identity, call }); },
      });
      evaluation = await evaluateWithDeadline(job, provider, 240_000);
    } catch (error) {
      evaluation = error instanceof EvaluationProviderError ? error : new EvaluationProviderError('temporary', true);
    }
    const result = evaluation instanceof EvaluationProviderError
      ? { error: evaluation.code, retryable: evaluation.retryable } : { report: evaluation };
    return database<{ status: ActiveState }>({ operation: 'settle-live', ...identity, result });
  }

  return async (event: DevCommand & { failure?: boolean }) => {
    const command = parseDevCommand(`queue/${event.kind}/${event.id}.json`);
    if (!command) throw new Error('Comando de processamento inválido.');
    if (event.failure) {
      if (command.kind === 'recording') await database({ operation: 'fail-recording', id: command.id });
      else await database({ operation: 'cancel-unfinished', id: command.id });
      return done;
    }
    return command.kind === 'recording' ? validateRecording(command.id) : evaluate(command.id);
  };
}
