import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createApp, type AppOptions } from '../server/app.js';
import { createDatabase } from '../server/db.js';
import { testDatabaseUrl } from '../server/local-database-config.js';
import { createPasswordProvider, type PasswordProvider } from '../server/passwords.js';

export const testPassword = 'Somente uma senha sintética 42!';
export const replacementPassword = 'Outra senha de teste completa 73!';
export const registrationConfirmations = { adultConfirmed: true, pilotTermsAccepted: true } as const;
export type PasswordTenant = { orgId: string; host: string };
export type PasswordUser = PasswordTenant & { userId: string; email: string };
export interface PasswordMail {
  id: string;
  challengeId: string;
  orgId: string;
  userId?: string;
  hostname: string;
  to: string;
  subject: string;
  purpose: 'registration' | 'invitation' | 'password_reset';
  createdAt: string;
  expiresAt: string;
  code?: string;
  link?: string;
  path: string;
}

export const passwordHeaders = (org: PasswordTenant, cookie?: string) => ({
  host: org.host, origin: `http://${org.host}`, 'x-matraca-request': '1', ...(cookie ? { cookie } : {}),
});

export function responseCookies(response: { headers: Record<string, string | string[] | number | undefined> }) {
  const values = response.headers['set-cookie'];
  return (Array.isArray(values) ? values : typeof values === 'string' ? [values] : [])
    .map(value => value.split(';')[0]).join('; ');
}

export function passwordResetToken(mail: PasswordMail) {
  if (mail.purpose !== 'password_reset' || !mail.link) throw new Error('Expected a synthetic password reset mail.');
  const link = new URL(mail.link);
  const token = link.hash.slice(1);
  if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) throw new Error('Reset token must be carried in the fragment.');
  return token;
}

/** Only synthetic identities, a dedicated PostgreSQL schema and private temporary mail. */
export async function createPasswordFixture(options: {
  passwordProvider?: PasswordProvider; host?: string;
  marketplaceCheckoutFixture?: AppOptions['marketplaceCheckoutFixture'];
  marketplaceClockFixture?: AppOptions['marketplaceClockFixture'];
} = {}) {
  const schema = `password_test_${randomUUID().replaceAll('-', '')}`;
  const base = testDatabaseUrl(), control = createDatabase(base), url = new URL(base);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = createDatabase(url.href), root = await mkdtemp(join(tmpdir(), 'matraca-password-'));
  const seedProvider = createPasswordProvider();
  let app: FastifyInstance | undefined;
  let schemaCreated = false;

  async function close() {
    await app?.close();
    await db.close();
    try { if (schemaCreated) await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await control.close(); await rm(root, { recursive: true, force: true }); }
  }

  async function tenant(kind: 'matraca' | 'partner' | 'backoffice' = 'matraca', hostname?: string): Promise<PasswordTenant> {
    const orgId = randomUUID(), slug = `password-${randomUUID()}`, host = hostname ?? `${slug}.localhost`;
    await db.query("INSERT INTO orgs(id,slug,name,kind) VALUES($1,$2,'Identidade sintética',$3)", [orgId, slug, kind]);
    await db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)', [host, orgId]);
    return { orgId, host };
  }

  try {
    await control.query(`CREATE SCHEMA ${schema}`);
    schemaCreated = true;
    const migrations = new URL('../server/migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, migrations), 'utf8'));
    }
    const org = await tenant('matraca', options.host);
    app = await createApp({ databaseUrl: url.href, storageRoot: join(root, 'objects'),
      passwordProvider: options.passwordProvider, marketplaceCheckoutFixture: options.marketplaceCheckoutFixture,
      marketplaceClockFixture: options.marketplaceClockFixture });

    async function seedUser(input: {
      org?: PasswordTenant; email?: string; name?: string; roles?: string[];
      status?: 'active' | 'invited' | 'suspended'; password?: string;
    } = {}): Promise<PasswordUser> {
      const target = input.org ?? org, userId = randomUUID(), email = input.email ?? `${userId}@example.test`;
      await db.query(`INSERT INTO users(id,org_id,email,name,roles,status) VALUES($1,$2,$3,$4,$5,$6)`,
        [userId, target.orgId, email, input.name ?? 'Pessoa sintética', input.roles ?? ['student'], input.status ?? 'active']);
      if (input.password !== undefined) {
        const encoded = await seedProvider.hash(input.password);
        await db.query(`INSERT INTO password_credentials(org_id,user_id,password_hash,revision,email_verified_at,changed_at)
          VALUES($1,$2,$3,1,clock_timestamp(),clock_timestamp())`, [target.orgId, userId, encoded]);
      }
      return { ...target, userId, email };
    }

    async function mail(orgId = org.orgId): Promise<PasswordMail[]> {
      const directory = join(root, 'mailbox', orgId);
      const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      return Promise.all(files.filter(file => file.endsWith('.json')).sort().map(async file => {
        const path = join(directory, file);
        return { ...JSON.parse(await readFile(path, 'utf8')) as Omit<PasswordMail, 'path'>, path };
      }));
    }

    async function seedSession(user: PasswordUser) {
      const raw = randomBytes(32).toString('base64url');
      await db.query(`INSERT INTO sessions(org_id,user_id,hostname,token_hash,expires_at)
        VALUES($1,$2,$3,$4,clock_timestamp()+interval '1 hour')`,
      [user.orgId, user.userId, user.host, createHash('sha256').update(raw).digest('hex')]);
      return `matraca_session=${raw}`;
    }

    return { db, app, root, storage: app.storage, org, tenant, seedUser, seedSession, mail, close, databaseUrl: url.href };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Block one expensive operation after computing its result, before the command can commit. */
export function passwordBarrier(provider = createPasswordProvider()) {
  let entered: (() => void) | undefined, release: (() => void) | undefined;
  let next: 'hash' | 'verify' | undefined;
  let gate: Promise<void> | undefined;
  const wrapped: PasswordProvider = {
    async hash(password) {
      const blocked = next === 'hash';
      if (blocked) next = undefined;
      const result = await provider.hash(password);
      if (blocked) { entered?.(); await gate; }
      return result;
    },
    async verify(encoded, password) {
      const blocked = next === 'verify';
      if (blocked) next = undefined;
      const result = await provider.verify(encoded, password);
      if (blocked) { entered?.(); await gate; }
      return result;
    },
    needsRehash: encoded => provider.needsRehash(encoded),
  };
  return {
    provider: wrapped,
    hold(operation: 'hash' | 'verify') {
      if (gate) throw new Error('Only one password barrier can be armed at a time.');
      next = operation;
      const reached = new Promise<void>(resolve => { entered = resolve; });
      gate = new Promise<void>(resolve => { release = resolve; });
      return { reached, release: () => { release?.(); gate = undefined; next = undefined; } };
    },
  };
}
