import * as argon2 from 'argon2';

export interface PasswordProvider {
  hash(password: string): Promise<string>;
  verify(encodedHash: string, password: string): Promise<boolean>;
  needsRehash(encodedHash: string): boolean;
}

export const PASSWORD_POLICY = Object.freeze({ minimumLength: 15, maximumLength: 128, maximumBytes: 512 });
const options = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1, hashLength: 32 } as const;
// Local, versioned denylist; no submitted password is sent to an external service.
const commonPasswords = new Set([
  '123456789012345', '1234567890123456', '12345678901234567890',
  'passwordpassword', 'passwordpasswordpassword', 'qwertyuiopasdfgh',
  'abcdefghijklmnop', 'senha12345678901', 'matracamatraca123',
]);

export class PasswordError extends Error {
  constructor(public readonly statusCode: 400 | 429, message: string) { super(message); this.name = 'PasswordError'; }
}

export function normalizePassword(value: string): string {
  const normalized = value.normalize('NFC');
  if (Buffer.byteLength(normalized, 'utf8') > PASSWORD_POLICY.maximumBytes
      || [...normalized].length > PASSWORD_POLICY.maximumLength) {
    throw new PasswordError(400, 'A senha deve ter entre 15 e 128 caracteres.');
  }
  return normalized;
}

export function validatePassword(value: string): string {
  const normalized = normalizePassword(value);
  if ([...normalized].length < PASSWORD_POLICY.minimumLength) {
    throw new PasswordError(400, 'A senha deve ter entre 15 e 128 caracteres.');
  }
  if (commonPasswords.has(normalized.toLowerCase()) || /^(.)\1+$/u.test(normalized)) {
    throw new PasswordError(400, 'Escolha uma senha menos comum.');
  }
  return normalized;
}

function supportedHash(encoded: string): boolean {
  if (encoded.length > 512) return false;
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/u.exec(encoded);
  if (!match) return false;
  const [, memory, passes, lanes, salt, digest] = match;
  return Number(memory) >= 19456 && Number(memory) <= 65536 && Number(passes) >= 2
    && Number(passes) <= 4 && Number(lanes) >= 1 && Number(lanes) <= 4
    && Buffer.from(salt, 'base64').length === 16 && Buffer.from(digest, 'base64').length === 32;
}

export function createPasswordProvider(limits: { maxConcurrent?: number; maxQueued?: number } = {}): PasswordProvider {
  const concurrent = limits.maxConcurrent ?? 2, queued = limits.maxQueued ?? 8;
  if (!Number.isInteger(concurrent) || concurrent < 1 || concurrent > 4
      || !Number.isInteger(queued) || queued < 0 || queued > 32) throw new Error('Limites de senha inválidos.');
  let active = 0;
  const waiting: Array<() => void> = [];
  async function work<T>(action: () => Promise<T>): Promise<T> {
    if (active >= concurrent) {
      if (waiting.length >= queued) throw new PasswordError(429, 'Tente novamente em instantes.');
      await new Promise<void>(resolve => waiting.push(resolve));
    } else active++;
    try { return await action(); }
    finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }
  return {
    hash: password => work(() => argon2.hash(validatePassword(password), options)),
    verify: (encodedHash, password) => work(async () => {
      if (!supportedHash(encodedHash)) return false;
      try { return await argon2.verify(encodedHash, normalizePassword(password)); }
      catch (error) { if (error instanceof PasswordError) return false; throw error; }
    }),
    needsRehash: encodedHash => !supportedHash(encodedHash) || argon2.needsRehash(encodedHash, options),
  };
}
