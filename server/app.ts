import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { configuration, localHostname } from './config.js';
import { webContentSecurity } from './web-security.js';
import { createDatabase } from './db.js';
import { avulsoMetricsDatabaseUrl, type AvulsoMetricOrigin } from './avulso-funnel.js';
import { LocalStorage } from './storage.js';
import { UploadCapacity } from './upload-capacity.js';
import { registerIdentity } from './auth.js';
import { registerPasswordIdentity } from './password-identity-routes.js';
import type { PasswordProvider } from './passwords.js';
import { marketplaceCheckoutServices, registerMarketplaceAccess } from './marketplace-access.js';
import { createMarketplaceCalendarClock, type MarketplaceClockFixture } from './marketplace-calendar-clock.js';
import { registerMarketplaceCalendar } from './marketplace-calendar-routes.js';
import { registerMarketplacePrivateLessonRoutes } from './marketplace-private-lesson-routes.js';
import { registerMarketplaceProgramRoutes } from './marketplace-program-routes.js';
import { registerMarketplaceProgramMeetings } from './marketplace-program-meetings-routes.js';
import { mayRescheduleMarketplacePrivateLessonTx, syncMarketplacePrivateLessonBookingTx } from './marketplace-private-lessons.js';
import type { MarketplaceCheckoutFixture } from './marketplace-order-contract.js';
import { registerMentorAssets } from './mentor-assets.js';
import { registerMentorProfiles } from './mentor-profile-routes.js';
import { registerMentorOfferCatalog } from './mentor-offer-catalog.js';
import { registerMentorOffers } from './mentor-offer-routes.js';
import { registerMarketplaceProposals } from './marketplace-proposal-routes.js';
import { registerMarketplaceCuration } from './marketplace-curation.js';
import { registerMarketplaceReputation } from './marketplace-reputation-routes.js';
import { registerMarketplaceRequests } from './marketplace-request-routes.js';
import { registerMarketplaceConversations } from './marketplace-conversations.js';
import { registerMarketplaceReports } from './marketplace-reports.js';
import { registerMarketplaceOrders } from './marketplace-order-routes.js';
import { registerMarketplaceOrderConversations } from './marketplace-order-conversation-routes.js';
import { registerMarketplaceNotifications } from './marketplace-notifications.js';
import { registerMarketplaceFinance } from './marketplace-finance-routes.js';
import { registerMarketplaceServiceCases } from './marketplace-service-case-routes.js';
import { marketplaceOrderBookingRequirements } from './marketplace-order-cancellation.js';
import { registerMarketplaceMaterialCommands } from './marketplace-material-routes.js';
import { registerMarketplaceMaterialReads } from './marketplace-material-reads.js';
import { registerMarketplaceHumanReviewRoutes } from './marketplace-human-review-routes.js';
import { closeMarketplaceMaterialReaders } from './marketplace-material-leases.js';
import { registerOrganizations } from './organizations.js';
import { registerEducation } from './education.js';
import { registerCredits } from './credits.js';
import { registerCourses } from './courses.js';
import { registerCourseAssets } from './course-assets.js';
import { registerCourseManagementReads } from './course-management-read.js';
import { registerRecordings } from './recordings.js';
import { reconcileRecordingUploads, recordingUploadLimits, registerRecordingUploads } from './recording-uploads.js';
import { registerEvaluations } from './evaluation/routes.js';
import { registerJourney } from './journey.js';
import { registerClientJourney } from './client-journey.js';
import { registerClientPractice } from './client-practice.js';
import { registerClientPracticeInsights } from './client-practice-insights.js';
import { registerMentoring } from './mentoring.js';
import { registerGamification } from './gamification.js';
import { registerCommerce } from './commerce.js';
import { registerBilling, type SandboxCloseGuard } from './billing.js';
import { financialClock, readOperationPolicy } from './operation-policy.js';
import { registerOperations } from './operations.js';
import type { LiveLimits } from './evaluation/live-policy.js';
import staticFiles from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export interface AppOptions {
  passwordProvider?: PasswordProvider;
  databaseUrl?: string;
  storageRoot?: string;
  clientRoot?: string;
  evaluationProvider?: 'mock' | 'openai';
  liveLimits?: LiveLimits;
  uploadLimits?: ConstructorParameters<typeof UploadCapacity>[2];
  resumableRecordings?: boolean;
  /** Trusted server-side clock for the local financial simulator. */
  billingNow?: (orgId: string) => Date | Promise<Date>;
  /** Proof of a disposable sandbox, checked in each early close transaction. */
  allowEarlySandboxClose?: SandboxCloseGuard;
  /** Explicit service availability and payment simulation for isolated checkout tests. */
  marketplaceCheckoutFixture?: MarketplaceCheckoutFixture;
  marketplaceClockFixture?: MarketplaceClockFixture;
  avulsoMetricOrigin?: AvulsoMetricOrigin;
}

export async function createApp(options: AppOptions = {}) {
  const config = configuration(options);
  const resumableRecordings = options.resumableRecordings ?? process.env.MATRACA_RESUMABLE_UPLOADS === '1';
  const db = createDatabase(avulsoMetricsDatabaseUrl(config.databaseUrl, options.avulsoMetricOrigin ?? config.avulsoMetricOrigin));
  const storage = new LocalStorage(config.storageRoot);
  const uploads = new UploadCapacity(db, storage, options.uploadLimits);
  const app = Fastify({ logger: false, trustProxy: false, bodyLimit: 1024 * 1024 });
  await app.register(cookie);
  app.setErrorHandler((error, _request, reply) => {
    const failure = error as { statusCode?: number; message?: string };
    const status = failure.statusCode;
    if (status && status >= 400 && status < 500) return reply.code(status).send({ error: failure.message ?? 'Solicitação inválida' });
    return reply.code(500).send({ error: 'Não foi possível concluir a operação. Tente novamente.' });
  });
  app.decorate('db', db);
  app.decorate('storage', storage);
  app.decorate('uploads', uploads);
  const cleanup = setInterval(() => {
    void uploads.reconcile().catch(() => {});
    void reconcileRecordingUploads(app).catch(() => {});
  }, 60_000);
  cleanup.unref();
  app.addHook('preClose', async () => { await closeMarketplaceMaterialReaders(db); });
  app.addHook('onClose', async () => { clearInterval(cleanup); await db.close(); });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Content-Security-Policy', webContentSecurity());
    reply.header('X-Frame-Options', 'DENY');
    if (!localHostname(request.headers.host)) return reply.code(400).send({ error: 'Domínio não permitido' });
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.headers['x-matraca-request'] !== '1') {
      return reply.code(403).send({ error: 'Solicitação não autorizada' });
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.headers.origin) {
      try {
        if (new URL(request.headers.origin).host !== request.headers.host) return reply.code(403).send({ error: 'Origem não permitida' });
      } catch { return reply.code(403).send({ error: 'Origem inválida' }); }
    }
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('Cache-Control', 'no-store');
  });
  app.get('/api/health', async (_request, reply) => {
    try {
      await db.query('SELECT 1');
      return { status: 'ok', service: 'matraca', database: 'ok', mode: 'local', version: '0.1.0' };
    } catch { return reply.code(503).send({ status: 'unavailable', service: 'matraca', database: 'unavailable', mode: 'local' }); }
  });
  await registerIdentity(app);
  await registerPasswordIdentity(app, options.passwordProvider);
  const checkoutServices = marketplaceCheckoutServices(options.marketplaceCheckoutFixture);
  const calendarClock = createMarketplaceCalendarClock(options.marketplaceClockFixture);
  app.decorate('marketplaceCalendarClock', calendarClock);
  await registerMarketplaceAccess(app, checkoutServices);
  await registerOrganizations(app);
  await registerMentorAssets(app);
  await registerMentorProfiles(app);
  await registerMentorOfferCatalog(app, checkoutServices);
  await registerMentorOffers(app);
  await registerMarketplaceRequests(app);
  await registerMarketplaceProposals(app);
  await registerMarketplaceCuration(app, config.marketplaceCurationChangesEnabled);
  await registerMarketplaceReputation(app, { clock: calendarClock, enabled: config.marketplaceReputationEnabled });
  await registerMarketplaceConversations(app);
  await registerMarketplaceReports(app);
  await registerMarketplaceOrders(app, checkoutServices, calendarClock, options.marketplaceCheckoutFixture);
  await registerMarketplaceOrderConversations(app, { services: checkoutServices, clock: calendarClock });
  await registerMarketplaceNotifications(app, calendarClock, config.marketplaceRemindersEnabled);
  await registerMarketplaceFinance(app, config.marketplacePayoutsEnabled);
  await registerMarketplaceServiceCases(app, {
    clock: calendarClock, bookingRequirements: marketplaceOrderBookingRequirements(options.marketplaceCheckoutFixture),
  });
  await registerMarketplaceCalendar(app, {
    services: checkoutServices, clock: calendarClock, canRematch: mayRescheduleMarketplacePrivateLessonTx,
    onConfirmedRematch: async (client, order, booking) =>
      syncMarketplacePrivateLessonBookingTx(client, order, booking, await calendarClock(client)),
  });
  await registerMarketplacePrivateLessonRoutes(app, calendarClock);
  await registerMarketplaceProgramRoutes(app, calendarClock, checkoutServices);
  await registerMarketplaceProgramMeetings(app, { clock: calendarClock, services: checkoutServices });
  await registerMarketplaceMaterialCommands(app, checkoutServices);
  await registerMarketplaceMaterialReads(app, checkoutServices);
  await registerMarketplaceHumanReviewRoutes(app, checkoutServices);
  await registerEducation(app);
  await registerCredits(app);
  await registerCourses(app);
  await registerCourseAssets(app);
  await registerCourseManagementReads(app);
  await registerRecordings(app, resumableRecordings ? recordingUploadLimits : undefined);
  if (resumableRecordings) await app.register(registerRecordingUploads);
  await registerEvaluations(app, options.evaluationProvider ?? 'mock', options.liveLimits);
  await registerJourney(app);
  await registerClientJourney(app, config.marketplaceSuggestionsEnabled);
  await registerClientPractice(app);
  await registerClientPracticeInsights(app);
  await registerMentoring(app);
  await registerGamification(app);
  await registerCommerce(app, {
    defaultPaymentScenario: async orgId => (await readOperationPolicy(db, orgId)).config.paymentScenario,
  });
  await registerBilling(app, {
    now: options.billingNow ?? (async orgId => financialClock((await readOperationPolicy(db, orgId)).config)),
    allowEarlySandboxClose: options.allowEarlySandboxClose,
  });
  await registerOperations(app, options.liveLimits);
  const clientRoot = resolve(options.clientRoot ?? 'dist/client');
  if (existsSync(resolve(clientRoot, 'index.html'))) {
    await app.register(staticFiles, { root: clientRoot, wildcard: false });
    app.setNotFoundHandler((request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api/') && request.headers.accept?.includes('text/html')) {
        return reply.type('text/html').sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Página ou recurso não encontrado.' });
    });
  }
  return app;
}

declare module 'fastify' {
  interface FastifyInstance { db: ReturnType<typeof createDatabase>; storage: LocalStorage; uploads: UploadCapacity }
}
