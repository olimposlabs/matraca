import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';

const awsHostname = /^[a-z0-9]{6,20}\.execute-api\.us-east-1\.amazonaws\.com$/u;
const assetPath = /^\/assets\/[A-Za-z0-9_-]+\.(?:css|js|png|webp|svg|woff2)$/u;
const pagePath = /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/u;
const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.woff2', 'font/woff2'],
]);

export function parseTemporaryDevHosts(value: string | undefined) {
  const hosts = value ? value.split(',') : [];
  if (hosts.length && (hosts.length !== 3 || new Set(hosts).size !== 3 || !hosts.every(host => awsHostname.test(host)))) {
    throw new Error('Endereços temporários da DEV inválidos.');
  }
  return hosts;
}

export function createDevPortal(hosts: string[], mediaBucket: string, root = new URL('../../portal/', import.meta.url)) {
  if (!/^matraca-dev-media-767479119152$/u.test(mediaBucket)) throw new Error('Bucket de mídia fora da DEV.');
  const mediaOrigin = 'https://' + mediaBucket + '.s3.us-east-1.amazonaws.com';
  const securityHeaders = {
    'content-security-policy': [
      "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
      "font-src 'self'", "media-src 'self' blob: " + mediaOrigin, "connect-src 'self' " + mediaOrigin, "worker-src 'self' blob:",
      "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
    ].join('; '),
    'strict-transport-security': 'max-age=31536000',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  };

  return {
    hosts: new Set(hosts),
    async serve(method: string, path: string) {
      if ((method !== 'GET' && method !== 'HEAD') || path.length > 300) return null;
      const asset = assetPath.test(path);
      const page = pagePath.test(path) || path === '/index.html';
      if (!asset && !page) return null;

      const file = asset ? path.slice(1) : 'index.html';
      const contentType = contentTypes.get(extname(file));
      if (!contentType) return null;
      try {
        const bytes = await readFile(new URL(file, root));
        // With Base64 encoding this remains below Lambda's 6 MB synchronous response limit.
        if (bytes.length > 4 * 1024 ** 2) return null;
        const headers: Record<string, string> = {
          ...securityHeaders, 'content-type': contentType,
          'cache-control': asset ? 'public, max-age=31536000, immutable' : 'no-store',
        };
        return { statusCode: 200, isBase64Encoded: true, body: method === 'HEAD' ? '' : bytes.toString('base64'), headers };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
  };
}
