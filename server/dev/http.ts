import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { createDevPortal } from './portal.js';

export const devHosts = ['dev.matraca.ia.br', 'parceiro.dev.matraca.ia.br', 'backoffice.dev.matraca.ia.br'] as const;
const hosts = new Set<string>(devHosts);
const digest = (value: string) => createHash('sha256').update(value).digest();
const forwarded = ['accept', 'content-type', 'origin', 'range', 'x-matraca-request'] as const;

export function devHostname(host: string | undefined, temporaryHosts?: ReadonlySet<string>): string | null {
  return host && (hosts.has(host) || temporaryHosts?.has(host)) ? host : null;
}

interface GatewayEvent {
  version?: string;
  rawPath?: string;
  rawQueryString?: string;
  cookies?: string[];
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext?: {
    accountId?: string;
    apiId?: string;
    domainName?: string;
    stage?: string;
    http?: { method?: string; sourceIp?: string };
  };
}

function problem(statusCode: number, error: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
  return { statusCode, headers, body: JSON.stringify({ error }) };
}

export function verifyDevOrigin(originToken: string) {
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(originToken)) throw new Error('Token da origem DEV inválido.');
  const expected = digest(originToken);
  return (headers: Record<string, string | undefined>) => {
    const token = headers['x-matraca-origin'];
    const address = headers['x-matraca-viewer-ip'];
    const host = devHostname(headers['x-matraca-viewer-host']);
    return token && timingSafeEqual(digest(token), expected) && host && address && isIP(address) ? { host, address } : null;
  };
}

export function devGateway(originToken: string, openApi: () => Promise<FastifyInstance>, portal?: ReturnType<typeof createDevPortal>) {
  const verify = verifyDevOrigin(originToken);
  return async (event: GatewayEvent) => {
    if (event?.version !== '2.0') return problem(403, 'Origem DEV não autorizada.');
    const headers = event.headers ?? {};
    const context = event.requestContext;
    const domain = context?.domainName;
    const direct = domain && portal?.hosts.has(domain);
    let origin;
    if (direct) {
      const address = context?.http?.sourceIp;
      if (context?.accountId === '767479119152' && context.stage === '$default'
        && domain === context.apiId + '.execute-api.us-east-1.amazonaws.com' && headers.host === domain
        && address && isIP(address)) origin = { host: domain, address };
    } else {
      origin = verify(headers);
    }
    if (!origin) return problem(403, 'Origem DEV não autorizada.');

    const { host, address } = origin;
    const method = context?.http?.method ?? '';
    const path = event.rawPath ?? '';
    const query = event.rawQueryString ?? '';
    if (direct && !path.startsWith('/api/') && path !== '/api') {
      return await portal?.serve(method, path) ?? problem(404, 'Página ou recurso não encontrado em DEV.');
    }
    if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE)$/u.test(method) || !/^\/api\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+$/iu.test(path)
      || path.length > 300 || query.length > 2048 || /[\r\n#]/u.test(query)) {
      return problem(404, 'Página ou recurso não encontrado em DEV.');
    }
    if (method !== 'GET' && method !== 'HEAD' && (headers.origin !== `https://${host}` || headers['x-matraca-request'] !== '1')) {
      return problem(403, 'Solicitação não autorizada.');
    }
    if (event.body && (event.isBase64Encoded || Buffer.byteLength(event.body) > 1024 ** 2)) {
      return problem(413, 'O envio de mídia usa a autorização de upload.');
    }
    const cookies = event.cookies?.join('; ') ?? headers.cookie;
    if (cookies && cookies.length > 4096) return problem(400, 'Sessão inválida.');
    const input: Record<string, string> = { host, 'x-forwarded-proto': 'https', 'x-forwarded-for': address };
    for (const name of forwarded) if (headers[name]) input[name] = headers[name];
    if (cookies) input.cookie = cookies;

    const app = await openApi();
    try {
      const response = await app.inject({ method, url: query ? `${path}?${query}` : path, headers: input, payload: event.body });
      const responseHeaders: Record<string, string> = { 'cache-control': 'no-store' };
      for (const key of ['content-type', 'location', 'retry-after', 'referrer-policy', 'x-content-type-options', 'x-frame-options']) {
        const value = response.headers[key];
        if (typeof value === 'string') responseHeaders[key] = value;
      }
      const setCookie = response.headers['set-cookie'];
      return {
        statusCode: response.statusCode, headers: responseHeaders, body: response.body,
        ...(setCookie ? { cookies: typeof setCookie === 'string' ? [setCookie] : setCookie } : {}),
      };
    } finally {
      await app.close();
    }
  };
}
