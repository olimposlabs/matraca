import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { probeMedia, MediaProbeError } from '../media/probe.js';

const fileLimit = 100 * 1024 ** 2;
const execute = promisify(execFile);
const input = {
  source: z.url().max(8192),
  bytes: z.number().int().min(1).max(fileLimit),
};
const command = z.discriminatedUnion('action', [
  z.object({ ...input, action: z.literal('probe') }).strict(),
  z.object({ ...input, action: z.literal('extract'), destination: z.url().max(8192),
    duration: z.number().int().min(1).max(300_000_000), container: z.enum(['mp4','webm','wav','mp3']),
    audio: z.boolean(), video: z.boolean(),
  }).strict(),
]);

function s3Url(value: string, bucket: string | undefined) {
  const endpoint = new URL(value);
  if (!bucket || endpoint.protocol !== 'https:' || endpoint.host !== `${bucket}.s3.us-east-1.amazonaws.com`
    || endpoint.username || endpoint.password || !endpoint.searchParams.has('X-Amz-Signature')) {
    throw new Error('Destino privado inválido.');
  }
  return endpoint;
}

export async function runDevDecoder(event: unknown) {
  const request = command.parse(event);
  const source = s3Url(request.source, process.env.MATRACA_MEDIA_BUCKET);
  const work = await mkdtemp(join(tmpdir(), 'matraca-media-'));
  try {
    const path = join(work, 'original');
    const signal = AbortSignal.timeout(75_000);
    const response = await fetch(source, { redirect: 'error', signal });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) !== request.bytes) {
      throw new Error('Objeto privado indisponível.');
    }
    let transferred = 0;
    const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      transferred += chunk.byteLength;
      if (transferred > request.bytes) return callback(new Error('Tamanho do objeto privado inválido.'));
      callback(null, chunk);
    } });
    await pipeline(Readable.from(response.body), limit, createWriteStream(path, { mode: 0o600, flags: 'wx' }), { signal });
    if ((await stat(path)).size !== request.bytes) throw new Error('Objeto privado incompleto.');

    if (request.action === 'probe') {
      try {
        return { media: await probeMedia(path, { maxBytes: fileLimit, maxDurationSeconds: 300, maxPackets: 1_000_000, signal }) };
      } catch (error) {
        if (error instanceof MediaProbeError && error.code !== 'ABORTED') return { invalid: true };
        throw error;
      }
    }

    const destination = s3Url(request.destination, process.env.MATRACA_WORK_BUCKET);
    const decoding = execute('/usr/local/bin/decode-media', [
      request.container, String(request.duration), request.audio ? '1' : '0', request.video ? '1' : '0',
    ], {
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C', MATRACA_DECODE_WORKDIR: work },
      timeout: 60_000, maxBuffer: 17 * 1024 ** 2, encoding: 'buffer', killSignal: 'SIGKILL', signal,
    });
    const child = decoding.child;
    // A failing decoder may close stdin while the file is still being copied.
    const sourceFile = createReadStream(path);
    const pipe = pipeline(sourceFile, child.stdin!, { signal });
    const [{ stdout }] = await Promise.all([decoding, pipe]);
    const stored = await fetch(destination, { method: 'PUT', body: new Uint8Array(stdout), redirect: 'error', signal });
    if (!stored.ok) throw new Error('Derivado privado indisponível.');
    return { bytes: stdout.byteLength };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
