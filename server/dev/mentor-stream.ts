import { request as localRequest, type IncomingMessage } from 'node:http';
import { pipeline } from 'node:stream/promises';
import type { Writable } from 'node:stream';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { registerIdentity } from '../auth.js';
import type { Database } from '../db.js';
import { MARKETPLACE_SERVICES } from '../marketplace-access.js';
import { createMarketplaceCalendarClock } from '../marketplace-calendar-clock.js';
import { registerMarketplaceMaterialReads } from '../marketplace-material-reads.js';
import type { OpenMaterialSource } from '../marketplace-material-leases.js';
import { connectDevAurora } from './aurora.js';
import { devHostname, verifyDevOrigin } from './http.js';
import { makeDevStorage } from './runtime.js';

const pathPattern = /^\/api\/marketplace\/orders\/[a-f0-9-]{36}\/materials\/[a-f0-9-]{36}\/media$/u;
type RestEvent = { path?: string; httpMethod?: string; headers?: Record<string, string | undefined> };
type OpenStream = (response: { statusCode: number; headers: Record<string, string> }) => Writable;
const forwarded = ['content-type','content-length','accept-ranges','content-range','content-disposition','content-security-policy','cache-control'];

async function openPrivateMediaApi(db: Database, openSource: OpenMaterialSource) {
  const app = Fastify({ logger: false, trustProxy: true });
  app.decorate('db', db);
  app.decorate('identityHostname', devHostname);
  app.decorate('marketplaceCalendarClock', createMarketplaceCalendarClock());
  app.addHook('onClose', async () => { await db.close(); });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!pathPattern.test(request.url) || !['GET', 'HEAD'].includes(request.method) || !devHostname(request.headers.host)) {
      return reply.code(404).send({ error: 'Material indisponível.' });
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    const failure = error as { statusCode?: number };
    const status = failure.statusCode;
    return reply.code(status && status >= 400 && status < 500 ? status : 503).send({ error: 'Material indisponível.' });
  });
  await app.register(cookie);
  await registerIdentity(app, false);
  await registerMarketplaceMaterialReads(app, MARKETPLACE_SERVICES, openSource);
  return app;
}

export function createDevMentorStream(originToken: string, connect: () => Promise<Database>, openSource: OpenMaterialSource) {
  const verify = verifyDevOrigin(originToken);
  return async (event: RestEvent, openStream: OpenStream) => {
    const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
    const origin = verify(headers);
    const method = event.httpMethod ?? '', path = event.path ?? '';
    if (!origin || !pathPattern.test(path) || !['GET', 'HEAD'].includes(method) || (headers.cookie?.length ?? 0) > 4096) {
      openStream({ statusCode: 403, headers: { 'cache-control': 'no-store' } }).end();
      return;
    }

    const app = await openPrivateMediaApi(await connect(), openSource);
    let liveBody: Writable | undefined;
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const address = app.server.address();
      if (!address || typeof address === 'string') throw new Error('Media bridge indisponível.');
      const mediaHeaders: Record<string, string> = {
        host: origin.host, 'x-forwarded-for': origin.address, 'x-forwarded-proto': 'https',
      };
      if (headers.cookie) mediaHeaders.cookie = headers.cookie;
      if (headers.range) mediaHeaders.range = headers.range;
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = localRequest({ host: '127.0.0.1', port: address.port, path, method, headers: mediaHeaders, agent: false }, resolve);
        req.once('error', reject);
        req.end();
      });
      const outgoing: Record<string, string> = {
        'cache-control': 'private, no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      };
      for (const name of forwarded) {
        const entry = response.headers[name];
        if (typeof entry === 'string') outgoing[name] = entry;
      }
      liveBody = openStream({ statusCode: response.statusCode ?? 503, headers: outgoing });
      await pipeline(response, liveBody);
    } catch {
      if (liveBody) liveBody.destroy();
      else openStream({ statusCode: 503, headers: { 'cache-control': 'no-store' } }).end();
    } finally {
      await app.close();
    }
  };
}

interface StreamingRuntime {
  streamifyResponse(handler: (event: RestEvent, stream: Writable) => Promise<void>): unknown;
  HttpResponseStream: { from(stream: Writable, metadata: Parameters<OpenStream>[0]): Writable };
}
const lambda = (globalThis as typeof globalThis & { awslambda?: StreamingRuntime }).awslambda;
export const mentor = typeof lambda?.streamifyResponse === 'function' ? lambda.streamifyResponse(async (event, output) => {
  const storage = makeDevStorage();
  const handler = createDevMentorStream(process.env.MATRACA_ORIGIN_TOKEN ?? '', connectDevAurora, storage.openSharedRecording);
  await handler(event, metadata => lambda.HttpResponseStream.from(output, metadata));
}) : undefined;
