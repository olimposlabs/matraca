import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { createDatabase } from '../server/db.js';
import { testDatabaseUrl } from '../server/local-database-config.js';
import { seedId } from '../scripts/seed-id.js';
import { createPasswordProvider } from '../server/passwords.js';
import { passwordHeaders, passwordResetToken, testPassword, type PasswordMail } from './password-identity-fixture.js';

it('upgrade 020→021 preserva acesso legado e históricos; primeira senha e seed não recriam a conta', async () => {
  const schema = `password_upgrade_${randomUUID().replaceAll('-', '')}`;
  const base = testDatabaseUrl(), control = createDatabase(base), url = new URL(base);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = createDatabase(url.href), root = await mkdtemp(join(tmpdir(), 'matraca-password-upgrade-'));
  let app: FastifyInstance | undefined;
  const env = { ...process.env, APP_MODE: 'local', MATRACA_MIGRATION_DATABASE_URL: url.href,
    DATABASE_URL: url.href, STORAGE_ROOT: join(root, 'objects'), EVALUATION_PROVIDER: 'mock' };
  const seed = () => promisify(execFile)('npm', ['run', 'db:seed'], { env });
  try {
    await control.query(`CREATE SCHEMA ${schema}`);
    const directory = new URL('../server/migrations/', import.meta.url), migration = '021_password_identity.sql';
    for (const file of (await readdir(directory)).filter(name => name.endsWith('.sql') && name < migration).sort()) {
      await db.query(await readFile(new URL(file, directory), 'utf8'));
    }
    await seed();
    const orgId = seedId('matraca'), userId = seedId('matraca:ana@exemplo.test');
    const host = 'matraca.localhost', email = 'ana@exemplo.test';
    const token = randomBytes(32).toString('base64url');
    await db.query(`INSERT INTO sessions(org_id,user_id,hostname,token_hash,expires_at)
      VALUES($1,$2,$3,$4,clock_timestamp()+interval '1 hour')`, [orgId, userId, host, createHash('sha256').update(token).digest('hex')]);
    await db.query(`INSERT INTO auth_tokens(org_id,user_id,hostname,token_hash,purpose,intent_hash,expires_at)
      VALUES($1,$2,$3,$4,'login',$5,clock_timestamp()+interval '15 minutes')`,
    [orgId, userId, host, createHash('sha256').update(randomBytes(32)).digest('hex'), createHash('sha256').update(randomBytes(32)).digest('hex')]);
    const snapshot = async () => ({
      users: (await db.query('SELECT id,org_id,email,name,roles,status FROM users ORDER BY id')).rows,
      wallets: (await db.query('SELECT org_id,user_id,balance,reserved FROM wallets ORDER BY org_id,user_id')).rows,
      entries: (await db.query('SELECT id,org_id,user_id,delta,source FROM wallet_entries ORDER BY id')).rows,
      schools: (await db.query('SELECT id,org_id FROM schools ORDER BY id')).rows,
      teachers: (await db.query('SELECT org_id,user_id,approval_status FROM teacher_profiles ORDER BY org_id,user_id')).rows,
      sessions: (await db.query('SELECT id,user_id,hostname,revoked_at FROM sessions ORDER BY id')).rows,
      tokens: (await db.query('SELECT id,user_id,hostname,used_at FROM auth_tokens ORDER BY id')).rows,
    });
    const before = await snapshot();
    await db.query(await readFile(new URL(migration, directory), 'utf8'));
    expect(await snapshot()).toEqual(before);
    expect((await db.query('SELECT user_id FROM password_credentials')).rowCount).toBe(0);
    expect((await db.query('SELECT id FROM identity_challenges')).rowCount).toBe(0);

    app = await createApp({ databaseUrl: url.href, storageRoot: join(root, 'objects'), identityMode: 'password' });
    const org = { orgId, host };
    const issued = await app.inject({ method: 'POST', url: '/api/auth/forgot-password', headers: passwordHeaders(org), payload: { email } });
    expect(issued.statusCode).toBe(202);
    const mailbox = join(root, 'mailbox', orgId), files = await readdir(mailbox);
    expect(files).toHaveLength(1);
    const mail = JSON.parse(await readFile(join(mailbox, files[0]), 'utf8')) as PasswordMail;
    const reset = await app.inject({ method: 'POST', url: '/api/auth/reset-password', headers: passwordHeaders(org),
      payload: { token: passwordResetToken(mail), password: testPassword } });
    expect(reset.statusCode, reset.body).toBe(204);
    const credential = (await db.query('SELECT password_hash,revision,email_verified_at FROM password_credentials WHERE user_id=$1', [userId])).rows[0];
    expect(credential.revision).toBe(1);
    expect(await createPasswordProvider().verify(credential.password_hash, testPassword)).toBe(true);
    expect((await db.query('SELECT id FROM users WHERE org_id=$1 AND email=$2', [orgId, email])).rows).toEqual([{ id: userId }]);
    expect((await db.query('SELECT id FROM sessions WHERE user_id=$1 AND revoked_at IS NULL', [userId])).rowCount).toBe(0);
    expect((await db.query('SELECT id FROM auth_tokens WHERE user_id=$1 AND used_at IS NULL', [userId])).rowCount).toBe(0);
    const financialBeforeSeed = { wallets: before.wallets, entries: before.entries };
    await seed();
    expect((await db.query('SELECT password_hash,revision,email_verified_at FROM password_credentials WHERE user_id=$1', [userId])).rows[0]).toEqual(credential);
    const afterSeed = await snapshot();
    expect({ wallets: afterSeed.wallets, entries: afterSeed.entries }).toEqual(financialBeforeSeed);
    expect(afterSeed.users).toEqual(before.users);
    expect(afterSeed.schools).toEqual(before.schools);
    expect(afterSeed.teachers).toEqual(before.teachers);
  } finally {
    await app?.close();
    await db.close();
    try { await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await control.close(); await rm(root, { recursive: true, force: true }); }
  }
});
