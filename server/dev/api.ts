import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import type { Database } from '../db.js';
import { registerIdentity } from '../auth.js';
import { registerPasswordIdentity } from '../password-identity-routes.js';
import { registerLoginTips } from '../login-tips.js';
import { registerRecordings, RecordingError } from '../recordings.js';
import { registerEvaluations } from '../evaluation/routes.js';
import { noLiveLimits, type LiveLimits } from '../evaluation/live-policy.js';
import { registerJourney } from '../journey.js';
import { registerClientJourney } from '../client-journey.js';
import { registerEducation } from '../education.js';
import { registerOperations } from '../operations.js';
import { registerOrganizationReads } from '../organizations.js';
import { registerCredits } from '../credits.js';
import { recordingUploadLimits } from '../recording-uploads.js';
import { UploadCapacity } from '../upload-capacity.js';
import { registerDevUploads } from './uploads.js';
import { connectDevAurora } from './aurora.js';
import { devGateway, devHostname } from './http.js';
import { createDevPortal, parseTemporaryDevHosts } from './portal.js';
import { devLiveLimits, makeDevStorage, type DevStorage } from './runtime.js';

type Storage = Pick<DevStorage, 'begin' | 'parts' | 'signPart' | 'finish' | 'abort' | 'remove' | 'dispatch' | 'signRead' | 'purgeRecording'>;

const readingRoutes = [
  /^\/api\/(health|context|login-tips|auth\/session|evaluation-capabilities|wallet|evaluations|recordings(?:\/options)?|journey)$/u,
  /^\/api\/(evaluations\/|recordings\/)[a-f0-9-]{36}(?:\/media)?$/u,
  /^\/api\/recordings\/uploads\/[a-f0-9-]{36}$/u,
  /^\/api\/journey\/(evolution|courses\/[a-f0-9-]{36})$/u,
  /^\/api\/me\/(onboarding|goals|today|goals\/[a-f0-9-]{36})$/u,
  /^\/api\/education\/(overview|(schools|people|classes|groups)\/[a-f0-9-]{36})$/u,
  /^\/api\/(org\/manage|backoffice\/(?:login-tips|orgs(?:\/[a-f0-9-]{36})?))$/u,
  /^\/api\/backoffice\/ops\/[a-f0-9-]{36}(?:\/(?:live-policy|sensitive-access|audit|jobs|students|reservations|avulso-funnel))?$/u,
];
const postRoutes = [
  /^\/api\/auth\/(login|logout)$/u,
  /^\/api\/(evaluations|evaluations\/[a-f0-9-]{36}\/cancel|recordings\/uploads)$/u,
  /^\/api\/recordings\/uploads\/[a-f0-9-]{36}\/(complete|parts\/[0-9]{1,2})$/u,
];

export function devRouteAllowed(method: string, url: string) {
  const path = url.split('?')[0];
  if (method === 'GET' || method === 'HEAD') return readingRoutes.some(pattern => pattern.test(path));
  if (method === 'POST') return postRoutes.some(pattern => pattern.test(path));
  if (method === 'PUT') return path === '/api/backoffice/login-tips';
  return method === 'DELETE' && /^\/api\/recordings\/uploads\/[a-f0-9-]{36}$/u.test(path);
}

export async function createDevApi(
  db: Database, storage: Storage, provider: 'mock' | 'openai', limits: LiveLimits,
  resolveHostname: typeof devHostname = devHostname,
) {
  // This instance is called only through the gateway adapter, which constructs the forwarded headers.
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 1024 ** 2 });
  app.decorate('db', db);
  app.decorate('identityHostname', resolveHostname);
  app.decorate('uploads', new UploadCapacity(db, null));
  app.addHook('onClose', async () => { await db.close(); });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer').header('X-Frame-Options', 'DENY');
    if (!resolveHostname(request.headers.host) || !devRouteAllowed(request.method, request.url)) {
      return reply.code(404).send({ error: 'Página ou recurso indisponível em DEV.' });
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    const failure = error as { statusCode?: number; message?: string };
    const status = failure.statusCode;
    if (status && status >= 400 && status < 500) return reply.code(status).send({ error: failure.message ?? 'Solicitação inválida.' });
    return reply.code(503).header('Retry-After', '3').send({ error: 'Preparando seu espaço. Tente novamente em instantes.' });
  });
  await app.register(cookie);
  app.get('/api/health', async () => {
    await db.query('SELECT 1');
    return { status: 'ok', service: 'matraca', database: 'ok', mode: 'dev' };
  });
  await registerIdentity(app, false);
  await registerPasswordIdentity(app);
  await registerLoginTips(app);
  await registerRecordings(app, {
    ...recordingUploadLimits,
    mediaUrl(recording, head) {
      if (!recording.object_version_id) throw new RecordingError(404, 'A mídia privada está indisponível.');
      return storage.signRead(recording.object_key, recording.object_version_id, recording.mime_type, head);
    },
  });
  await registerDevUploads(app, storage);
  await registerEvaluations(app, provider, limits, id => storage.dispatch({
    kind: provider === 'mock' ? 'mock-evaluation' : 'evaluation', id,
  }));
  await registerJourney(app);
  await registerClientJourney(app, false);
  await registerEducation(app);
  await registerOrganizationReads(app);
  await registerCredits(app);
  await registerOperations(app, limits);
  return app;
}

export function createDevApiHandler(env: NodeJS.ProcessEnv = process.env) {
  const provider = env.EVALUATION_PROVIDER === 'openai' ? 'openai' : 'mock';
  const limits = provider === 'openai' ? devLiveLimits(env) : noLiveLimits;
  const storage = makeDevStorage(env);
  const hosts = parseTemporaryDevHosts(env.MATRACA_DEV_PORTAL_HOSTS);
  const portal = hosts.length ? createDevPortal(hosts, env.MATRACA_MEDIA_BUCKET ?? '') : undefined;
  return devGateway(env.MATRACA_ORIGIN_TOKEN ?? '', () => connectDevAurora(env)
    .then(db => createDevApi(db, storage, provider, limits, host => devHostname(host, portal?.hosts))), portal);
}
