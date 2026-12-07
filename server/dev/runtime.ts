import { S3Client } from '@aws-sdk/client-s3';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { liveLimitsSchema } from '../evaluation/live-policy.js';
import { DevStorage } from './storage.js';

export type { DevStorage };

export function makeDevStorage(env: NodeJS.ProcessEnv = process.env) {
  if (env.APP_MODE !== 'aws-dev' || env.AWS_REGION !== 'us-east-1') throw new Error('Runtime AWS fora do ambiente DEV.');
  return new DevStorage(new S3Client({ region: 'us-east-1', maxAttempts: 2, requestChecksumCalculation: 'WHEN_REQUIRED' }),
    env.MATRACA_MEDIA_BUCKET ?? '', env.MATRACA_WORK_BUCKET ?? '');
}

export function devLiveLimits(env: NodeJS.ProcessEnv) {
  return liveLimitsSchema.parse({
    requests: Math.min(Number(env.LIVE_EVAL_MAX_REQUESTS ?? 0), 2),
    minutes: Math.min(Number(env.LIVE_EVAL_MAX_MINUTES ?? 0), 6),
    calls: Math.min(Number(env.LIVE_EVAL_MAX_CALLS ?? 0), 24),
  });
}

export function devInvocation(functionArn: string | undefined) {
  if (!functionArn || !/^arn:aws:lambda:us-east-1:767479119152:function:matraca-dev-[a-z0-9-]+:[A-Za-z0-9_-]+$/u.test(functionArn)) {
    throw new Error('Função de destino fora do ambiente DEV.');
  }
  const client = new LambdaClient({ region: 'us-east-1', maxAttempts: 1 });
  return async <T>(input: object, signal?: AbortSignal): Promise<T> => {
    const command = new InvokeCommand({ FunctionName: functionArn, Payload: Buffer.from(JSON.stringify(input)) });
    const result = await client.send(command, { abortSignal: signal });
    if (result.FunctionError || !result.Payload) throw new Error('Execução interna DEV indisponível.');
    return JSON.parse(Buffer.from(result.Payload).toString('utf8')) as T;
  };
}
