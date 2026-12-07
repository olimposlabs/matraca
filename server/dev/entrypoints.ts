import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { createDevApiHandler } from './api.js';
import { connectDevAurora } from './aurora.js';
import { bootstrapDev } from './bootstrap.js';
import { createDevExecution } from './execution.js';
import { devJobCommand } from './jobs.js';
import { devLiveLimits, makeDevStorage } from './runtime.js';
import { parseDevCommand, type DevCommand } from './storage.js';
export { mentor } from './mentor-stream.js';

type S3Event = { account?: string; region?: string; source?: string; 'detail-type'?: string;
  detail?: { bucket?: { name?: string }; object?: { key?: string } } };

export function createDevStarter(env: NodeJS.ProcessEnv = process.env, client = new SFNClient({ region: 'us-east-1' })) {
  const stateMachineArn = env.MATRACA_STATE_MACHINE_ARN;
  if (!stateMachineArn || !/^arn:aws:states:us-east-1:767479119152:stateMachine:matraca-dev-[a-z0-9-]+:[A-Za-z0-9_-]+$/u.test(stateMachineArn)) {
    throw new Error('Máquina de estados fora do ambiente DEV.');
  }
  return async (event: S3Event) => {
    const key = event.detail?.object?.key ?? '';
    const command = parseDevCommand(key);
    if (event.account !== '767479119152' || event.region !== 'us-east-1' || event.source !== 'aws.s3'
      || event['detail-type'] !== 'Object Created' || event.detail?.bucket?.name !== env.MATRACA_WORK_BUCKET || !command) {
      return { accepted: false };
    }
    try {
      await client.send(new StartExecutionCommand({
        stateMachineArn, name: `${command.kind}-${command.id}`, input: JSON.stringify(command),
      }));
    } catch (error) {
      if ((error as { name?: string })?.name !== 'ExecutionAlreadyExists') throw error;
    }
    return { accepted: true };
  };
}

let gateway: ReturnType<typeof createDevApiHandler> | undefined;
let starter: ReturnType<typeof createDevStarter> | undefined;
let execution: ReturnType<typeof createDevExecution> | undefined;

export function api(event: Parameters<ReturnType<typeof createDevApiHandler>>[0]) {
  return (gateway ??= createDevApiHandler())(event);
}

export function start(event: S3Event) {
  return (starter ??= createDevStarter())(event);
}

export function execute(event: DevCommand) {
  return (execution ??= createDevExecution())(event);
}

export function bootstrap(event: unknown) {
  return bootstrapDev(event);
}

export async function jobs(event: unknown) {
  const storage = makeDevStorage();
  const db = await connectDevAurora();
  try {
    return await devJobCommand(db, storage, devLiveLimits(process.env), event);
  } finally {
    await db.close();
  }
}
