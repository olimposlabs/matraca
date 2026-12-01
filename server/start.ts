import { parseArgs } from 'node:util';
import { sandboxBillingError, sandboxCloseGuard } from '../scripts/sandbox-billing.js';
import { createApp } from './app.js';
import { configuration } from './config.js';
import { MockEvaluationProvider } from './evaluation/provider.js';
import { startEvaluationWorker } from './evaluation/worker.js';
import { evaluationConfiguration, loadOpenAIKey } from './evaluation/openai-config.js';
import { createOpenAIProvider } from './evaluation/openai-runtime.js';
import { verifiedMediaExecutor } from './media/executor.js';
import { requireRuntimeDatabase } from './db-runtime.js';
import { startMarketplaceNotificationWorker } from './marketplace-notification-worker.js';
import { startMarketplacePayoutWorker } from './marketplace-payout-worker.js';
import { startMarketplaceServiceCaseWorker } from './marketplace-service-case-reconciliation.js';
const evaluation = evaluationConfiguration();
const { values: { sandbox } } = parseArgs({ options: { sandbox: { type: 'string' } } });
const { databaseUrl, storageRoot, port, marketplaceRemindersEnabled, marketplacePayoutsEnabled } = configuration();
const allowEarlySandboxClose = sandbox === undefined ? undefined : sandboxCloseGuard(sandbox, { databaseUrl, storageRoot });
const app = await createApp({
  databaseUrl, storageRoot, clientRoot: process.env.APP_CLIENT_ROOT, evaluationProvider: evaluation.kind, liveLimits: evaluation.liveLimits,
  allowEarlySandboxClose, avulsoMetricOrigin: sandbox === undefined ? undefined : 'synthetic',
});
const provider = await (async () => {
  try {
    await requireRuntimeDatabase(app.db, databaseUrl);
    if (allowEarlySandboxClose && !await app.db.transaction(allowEarlySandboxClose)) throw new Error(sandboxBillingError);
    if (evaluation.kind === 'mock') return new MockEvaluationProvider();
    const executor = await verifiedMediaExecutor();
    const apiKey = await loadOpenAIKey();
    return createOpenAIProvider(app.db, app.storage, {
      apiKey, executor, audioModel: evaluation.audioModel, reportModel: evaluation.reportModel, instance: evaluation.liveLimits,
    });
  } catch (error) {
    await app.close();
    throw error;
  }
})();
await app.listen({ host: '127.0.0.1', port });
process.stdout.write(`Matraca API local disponível na porta ${port}. Avaliações: ${evaluation.kind}.\n`);
const stopEvaluation = startEvaluationWorker(app.db, provider);
const stopNotifications = startMarketplaceNotificationWorker(app.db, storageRoot, {
  clock: app.marketplaceCalendarClock, remindersEnabled: marketplaceRemindersEnabled,
});
const stopCases = startMarketplaceServiceCaseWorker(app.db, {
  clock: app.marketplaceCalendarClock,
  onError: () => process.stderr.write('A fila de casos de serviço retomará a conferência no próximo ciclo.\n'),
});
const stopPayouts = startMarketplacePayoutWorker(app.db, {
  clock: app.marketplaceCalendarClock, payoutsEnabled: marketplacePayoutsEnabled,
});
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    if (stopping) return;
    stopping = true;
    void Promise.all([stopEvaluation(), stopNotifications(), stopCases(), stopPayouts()])
      .then(() => app.close()).then(() => process.exit(0), () => process.exit(1));
  });
}
