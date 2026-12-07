import { runDevDecoder } from './decoder.js';

const runtime = process.env.AWS_LAMBDA_RUNTIME_API;
if (!runtime || !/^[a-z0-9.-]+:[0-9]{1,5}$/iu.test(runtime)) throw new Error('Runtime Lambda indisponível.');
const base = `http://${runtime}/2018-06-01/runtime/invocation`;

for (;;) {
  const next = await fetch(`${base}/next`);
  const requestId = next.headers.get('lambda-runtime-aws-request-id');
  if (!next.ok || !requestId || !/^[a-f0-9-]{36}$/iu.test(requestId)) throw new Error('Invocação inválida.');
  let path = 'response';
  let body: unknown;
  try { body = await runDevDecoder(await next.json()); }
  catch {
    path = 'error';
    body = { errorMessage: 'O processamento de mídia DEV falhou.', errorType: 'MediaDecodeError' };
  }
  const result = await fetch(`${base}/${requestId}/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!result.ok) throw new Error('O runtime não confirmou a resposta.');
}
