import { apiJson, ApiError } from './api';
import type { RecordingView } from './recordings';

interface Intent {
  id: string;
  status: 'uploading' | 'validating' | 'complete' | 'cancelled' | 'failed' | 'expired';
  receivedParts: number[];
}
const endpoint = '/api/recordings/uploads';

export function startRecordingUpload(file: File, metadata: object, onProgress: (percent: number) => void) {
  const body = new FormData();
  body.append('metadata', JSON.stringify(metadata));
  body.append('file', file, file.name);
  const xhr = new XMLHttpRequest();
  const result = new Promise<RecordingView>((resolve, reject) => {
    xhr.open('POST', '/api/recordings');
    xhr.setRequestHeader('x-matraca-request', '1');
    xhr.timeout = 600_000;
    xhr.upload.onprogress = event => {
      if (event.lengthComputable) onProgress(Math.round(event.loaded / event.total * 100));
    };
    xhr.responseType = 'json';
    xhr.onload = () => {
      const data = xhr.response as { error?: string; recording?: RecordingView } | null;
      if (xhr.status === 201 && data?.recording?.id) return resolve(data.recording);
      reject(new ApiError(xhr.status, typeof data?.error === 'string' && data.error.length <= 500
        ? data.error : 'Não foi possível confirmar o envio. Confira o histórico antes de tentar novamente.'));
    };
    xhr.onerror = () => reject(new Error('A conexão foi interrompida. Confira seu histórico antes de tentar enviar novamente.'));
    xhr.ontimeout = () => reject(new Error('O envio demorou além do esperado. Confira seu histórico antes de tentar novamente.'));
    xhr.onabort = () => reject(new DOMException('Envio cancelado', 'AbortError'));
    xhr.send(body);
  });
  return { result, abort: () => xhr.abort(), cancel: () => Promise.resolve(xhr.abort()) };
}

async function hash(contents: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', contents);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function sendPart(path: string, part: Blob, signal: AbortSignal, progress: (bytes: number) => void, checksum?: string) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', path);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (checksum) xhr.setRequestHeader('x-amz-checksum-sha256', checksum);
    else xhr.setRequestHeader('x-matraca-request', '1');
    xhr.timeout = 120_000;
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort, { once: true });
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    xhr.upload.onprogress = event => progress(Math.min(event.loaded, part.size));
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      if (xhr.status === 401) window.dispatchEvent(new Event('matraca:session-expired'));
      reject(new ApiError(xhr.status, 'Não foi possível confirmar a parte. Selecione o mesmo arquivo para retomar o envio.'));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new ApiError(0, 'A conexão foi interrompida. Você pode retomar o envio do mesmo arquivo.'));
    xhr.onabort = () => reject(new DOMException('Envio interrompido', 'AbortError'));
    xhr.send(part);
  });
}

/** Persists only the attempt identifier in the current tab so a reselected file can resume. */
export function startResumableRecordingUpload(
  file: File, metadata: object, partBytes: number, scope: string, onProgress: (percent: number, bytes: number) => void,
  transport?: 's3',
) {
  const controller = new AbortController();
  const { signal } = controller;
  let storageKey = '';
  let intent: Intent | undefined;
  const readKey = () => {
    try { return sessionStorage.getItem(storageKey); } catch { return null; }
  };
  const saveKey = (value: string) => {
    try { sessionStorage.setItem(storageKey, value); } catch { /* Some browsers disable session storage. */ }
  };
  const removeKey = () => {
    try { sessionStorage.removeItem(storageKey); } catch { /* Some browsers disable session storage. */ }
  };
  const abort = () => controller.abort();

  async function send() {
    const parts: Blob[] = [];
    const partHashes: string[] = [];
    for (let offset = 0; offset < file.size; offset += partBytes) {
      signal.throwIfAborted();
      const part = file.slice(offset, offset + partBytes);
      parts.push(part);
      partHashes.push(await hash(await part.arrayBuffer()));
    }
    const contents = { metadata, filename: file.name, bytes: file.size, partHashes };
    const fingerprint = await hash(new TextEncoder().encode(JSON.stringify(contents)).buffer);
    signal.throwIfAborted();
    storageKey = `matraca:recording-upload:${scope}:${fingerprint}`;
    const manifest = { ...contents, clientKey: readKey() ?? crypto.randomUUID() };
    const begin = () => {
      saveKey(manifest.clientKey);
      return apiJson<Intent>(endpoint, { method: 'POST', body: manifest, signal });
    };
    intent = await begin();
    if (['expired', 'failed', 'cancelled'].includes(intent.status)) {
      manifest.clientKey = crypto.randomUUID();
      intent = await begin();
    }
    const path = `${endpoint}/${intent.id}`;
    const completed = new Set(intent.status === 'complete' || intent.status === 'validating'
      ? parts.map((_part, index) => index + 1) : intent.receivedParts);
    let uploaded = parts.reduce((bytes, part, index) => bytes + (completed.has(index + 1) ? part.size : 0), 0);
    const progress = (bytes: number) => onProgress(Math.floor(bytes / file.size * 100), bytes);
    progress(uploaded);
    for (const [index, part] of parts.entries()) {
      if (completed.has(index + 1)) continue;
      const target = `${path}/parts/${index + 1}`;
      const progressPart = (bytes: number) => progress(Math.min(uploaded + bytes, file.size - 1));
      if (transport === 's3') {
        const { url, checksumSha256 } = await apiJson<{ url: string; checksumSha256: string }>(target, { method: 'POST', signal });
        const signed = new URL(url);
        if (signed.protocol !== 'https:' || !/^matraca-dev-[a-z0-9-]+\.s3\.us-east-1\.amazonaws\.com$/u.test(signed.hostname)) {
          throw new Error('A autorização de upload privado está indisponível.');
        }
        await sendPart(url, part, signal, progressPart, checksumSha256);
      } else await sendPart(target, part, signal, progressPart);
      uploaded += part.size;
      progress(uploaded);
    }
    const completedUpload = await apiJson<{ recording?: RecordingView }>(`${path}/complete`, {
      method: 'POST', body: manifest, signal, timeoutMs: 45_000,
    });
    const recording = completedUpload.recording ?? await validatedRecording(path, intent.id, signal);
    removeKey();
    return recording;
  }
  return {
    result: send(),
    abort,
    async cancel() {
      abort();
      if (intent) await apiJson(`${endpoint}/${intent.id}`, { method: 'DELETE' });
      if (storageKey) removeKey();
    },
  };
}

async function validatedRecording(path: string, id: string, signal: AbortSignal) {
  let delay = 1000;
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await new Promise<void>(resolve => window.setTimeout(resolve, delay));
    signal.throwIfAborted();
    const { status } = await apiJson<Intent>(path, { signal });
    if (status === 'complete') {
      const { recording } = await apiJson<{ recording: RecordingView }>(`/api/recordings/${id}`, { signal });
      return recording;
    }
    if (status !== 'validating') throw new ApiError(409, 'A gravação não passou pela validação. Confira o formato e a duração.');
    delay = Math.min(delay * 2, 8000);
  }
  throw new ApiError(0, 'A verificação segue em andamento. Retome o envio do mesmo arquivo para consultar o resultado.');
}
