import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../server/db.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import { createPasswordProvider } from '../server/passwords.js';
import { createPasswordFixture, passwordBarrier, passwordHeaders, testPassword, registrationConfirmations,
  type PasswordTenant, type PasswordUser } from './password-identity-fixture.js';

describe('retenção das credenciais e dos cadastros avulsos', () => {
  let fixture: Awaited<ReturnType<typeof createPasswordFixture>>;
  let barrier: ReturnType<typeof passwordBarrier>;
  beforeEach(async () => {
    barrier = passwordBarrier();
    fixture = await createPasswordFixture({ passwordProvider: barrier.provider });
  });
  afterEach(async () => { await fixture?.close(); });

  async function challenge(target: PasswordTenant, recipient: string, options: { user?: PasswordUser; expired?: boolean } = {}) {
    const id = randomUUID();
    const purpose = options.user ? 'password_reset' : 'registration';
    const digest = createHash('sha256').update(id).digest('hex');
    const pending = options.user ? null : await createPasswordProvider().hash(testPassword);
    const now = Date.now(), created = new Date(now - (options.expired ? 3 * 86400_000 : 60_000));
    const expires = new Date(now + (options.expired ? -2 * 86400_000 : 600_000));
    await fixture.db.query(`INSERT INTO identity_challenges
      (id,org_id,hostname,user_id,purpose,recipient,secret_hash,intent_hash,registration_name,
       registration_role,pending_password_hash,created_at,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [id, target.orgId, target.host, options.user?.userId ?? null, purpose, recipient, digest,
      options.user ? null : digest, options.user ? null : 'Cadastro sintético', options.user ? null : 'mentor', pending, created, expires]);
    const folder = join(fixture.root, 'mailbox', target.orgId);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, `${id}.json`), JSON.stringify({ id, challengeId: id, orgId: target.orgId,
      userId: options.user?.userId, hostname: target.host, to: recipient, purpose,
      createdAt: created.toISOString(), expiresAt: expires.toISOString(), code: options.user ? undefined : '01234567' }), { mode: 0o600 });
    return id;
  }

  it('remove mentor sem aluno, PHC e códigos por destinatário, preservando outra organização', async () => {
    const mentor = await fixture.seedUser({ roles: ['mentor'], password: testPassword });
    const other = await fixture.seedUser({ org: await fixture.tenant(), email: mentor.email, password: testPassword });
    await fixture.db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [mentor.orgId, mentor.userId]);
    await fixture.seedSession(mentor);
    await challenge(mentor, mentor.email, { user: mentor });
    await challenge(mentor, mentor.email); // Interrupted signup before the identity was provisioned elsewhere.
    const kept = await challenge(other, other.email, { user: other });
    const scope = { orgId: mentor.orgId, userId: mentor.userId };
    await expect(privacyPlan(fixture.db, fixture.storage, { orgId: mentor.orgId, studentId: mentor.userId }))
      .rejects.toThrow('Aluno não encontrado');
    const preview = await privacyPlan(fixture.db, fixture.storage, scope);
    expect(preview).toMatchObject({ accounts: 1, passwordCredentials: 1, identityChallenges: 2, mailboxFiles: 2, mentorApplications: 1 });
    expect(JSON.stringify(preview)).not.toContain(mentor.email);
    await applyPrivacy(fixture.db, fixture.storage, scope, preview.fingerprint);
    expect((await fixture.db.query('SELECT password_hash FROM password_credentials WHERE user_id=$1', [mentor.userId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE org_id=$1', [mentor.orgId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT id FROM sessions WHERE user_id=$1', [mentor.userId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT status FROM mentor_applications WHERE user_id=$1', [mentor.userId])).rows[0].status).toBe('suspended');
    expect((await fixture.db.query('SELECT status,email,privacy_erased_at FROM users WHERE id=$1', [mentor.userId])).rows[0])
      .toMatchObject({ status: 'suspended', email: expect.stringMatching(/@local\.invalid$/u), privacy_erased_at: expect.any(Date) });
    expect((await fixture.db.query('SELECT status FROM orgs WHERE id=$1', [mentor.orgId])).rows[0].status).toBe('active');
    expect((await fixture.db.query('SELECT password_hash FROM password_credentials WHERE user_id=$1', [other.userId])).rowCount).toBe(1);
    expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE id=$1', [kept])).rowCount).toBe(1);
    expect(await fixture.mail(mentor.orgId)).toHaveLength(0);
    expect(await fixture.mail(other.orgId)).toHaveLength(1);
    const again = await privacyPlan(fixture.db, fixture.storage, scope);
    expect(again).toMatchObject({ passwordCredentials: 0, identityChallenges: 0, mailboxFiles: 0, mentorApplications: 0 });
    await applyPrivacy(fixture.db, fixture.storage, scope, again.fingerprint);
  });

  it('expira cadastros pendentes e caixa local sem expirar credenciais ou código recente', async () => {
    const user = await fixture.seedUser({ password: testPassword });
    const expired = await challenge(fixture.org, 'pendente@example.test', { expired: true });
    const active = await challenge(user, user.email, { user });
    const plan = await privacyPlan(fixture.db, fixture.storage, {});
    expect(plan).toMatchObject({ accounts: 0, identityChallenges: 1, passwordCredentials: 0, mailboxFiles: 1 });
    await applyPrivacy(fixture.db, fixture.storage, {}, plan.fingerprint);
    expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE id=$1', [expired])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE id=$1', [active])).rowCount).toBe(1);
    expect((await fixture.db.query('SELECT user_id FROM password_credentials WHERE user_id=$1', [user.userId])).rowCount).toBe(1);
    expect(await fixture.mail()).toHaveLength(1);
  });

  it('recusa manifesto anterior à troca de senha ou à nova tentativa de código', async () => {
    const user = await fixture.seedUser({ password: testPassword });
    const id = await challenge(user, user.email, { user });
    const scope = { orgId: user.orgId, userId: user.userId };
    const before = await privacyPlan(fixture.db, fixture.storage, scope);
    await fixture.db.query('UPDATE password_credentials SET revision=revision+1,changed_at=clock_timestamp() WHERE user_id=$1', [user.userId]);
    await expect(applyPrivacy(fixture.db, fixture.storage, scope, before.fingerprint)).rejects.toThrow('A seleção mudou');
    const revised = await privacyPlan(fixture.db, fixture.storage, scope);
    await fixture.db.query('UPDATE identity_challenges SET attempts=attempts+1 WHERE id=$1', [id]);
    await expect(applyPrivacy(fixture.db, fixture.storage, scope, revised.fingerprint)).rejects.toThrow('A seleção mudou');
    expect((await fixture.db.query('SELECT status FROM users WHERE id=$1', [user.userId])).rows[0].status).toBe('active');
  });

  it('retoma após falha parcial com conta congelada e sem reativar credenciais', async () => {
    const user = await fixture.seedUser({ roles: ['mentor'], password: testPassword });
    await fixture.seedSession(user);
    await challenge(user, user.email, { user });
    const scope = { orgId: user.orgId, userId: user.userId };
    const plan = await privacyPlan(fixture.db, fixture.storage, scope);
    let fail = true;
    const interrupted: Database = { ...fixture.db, transaction: fn => fixture.db.transaction(client => fn(new Proxy(client, {
      get(target, key) {
        if (key !== 'query') return Reflect.get(target, key);
        return (sql: string, parameters?: unknown[]) => {
          if (fail && sql.startsWith('DELETE FROM password_credentials')) { fail = false; throw new Error('Falha sintética de persistência'); }
          return target.query(sql, parameters);
        };
      },
    }))) };
    await expect(applyPrivacy(interrupted, fixture.storage, scope, plan.fingerprint)).rejects.toThrow('Falha sintética');
    expect((await fixture.db.query('SELECT status,privacy_erasure_started_at FROM users WHERE id=$1', [user.userId])).rows[0])
      .toMatchObject({ status: 'suspended', privacy_erasure_started_at: expect.any(Date) });
    expect((await fixture.db.query('SELECT id FROM sessions WHERE user_id=$1 AND revoked_at IS NULL', [user.userId])).rowCount).toBe(0);
    const retry = await privacyPlan(fixture.db, fixture.storage, scope);
    await applyPrivacy(fixture.db, fixture.storage, scope, retry.fingerprint);
    expect((await fixture.db.query('SELECT user_id FROM password_credentials WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE org_id=$1', [user.orgId])).rowCount).toBe(0);
  });

  it('remove cadastro de uma organização vazia e rejeita seleção ambígua ou backoffice', async () => {
    await challenge(fixture.org, 'sem-conta@example.test');
    const scope = { orgId: fixture.org.orgId };
    const plan = await privacyPlan(fixture.db, fixture.storage, scope);
    expect(plan).toMatchObject({ accounts: 0, identityChallenges: 1, mailboxFiles: 1 });
    await applyPrivacy(fixture.db, fixture.storage, scope, plan.fingerprint);
    expect((await fixture.db.query('SELECT id FROM identity_challenges')).rowCount).toBe(0);
    const backoffice = await fixture.tenant('backoffice');
    const operator = await fixture.seedUser({ org: backoffice, roles: ['operator'] });
    await expect(privacyPlan(fixture.db, fixture.storage, { orgId: operator.orgId, userId: operator.userId })).rejects.toThrow('Organização');
    await expect(privacyPlan(fixture.db, fixture.storage, { orgId: operator.orgId, userId: operator.userId, studentId: operator.userId }))
      .rejects.toThrow('um único seletor');
  });

  it('não emite cadastro ou mailbox depois do expurgo que ocorreu durante o hash', async () => {
    const gate = barrier.hold('hash');
    const pending = fixture.app.inject({ method: 'POST', url: '/api/auth/register/mentor',
      headers: passwordHeaders(fixture.org),
      payload: { name: 'Mentor sintético', email: 'corrida@example.test', password: testPassword, ...registrationConfirmations },
    }).then(response => response);
    await gate.reached;
    try {
      const scope = { orgId: fixture.org.orgId };
      const preview = await privacyPlan(fixture.db, fixture.storage, scope);
      await applyPrivacy(fixture.db, fixture.storage, scope, preview.fingerprint);
    } finally { gate.release(); }
    expect((await pending).statusCode).toBe(202);
    expect((await fixture.db.query('SELECT id FROM identity_challenges')).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT id FROM users')).rowCount).toBe(0);
    expect(await fixture.mail()).toHaveLength(0);
  });
});
