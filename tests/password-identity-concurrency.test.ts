import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPasswordFixture, passwordBarrier, passwordHeaders, passwordResetToken, responseCookies,
  testPassword, replacementPassword, registrationConfirmations, type PasswordTenant, type PasswordUser } from './password-identity-fixture.js';

describe('AV02: confirmação e revisão de credencial sob concorrência', () => {
  const barrier = passwordBarrier();
  let fixture: Awaited<ReturnType<typeof createPasswordFixture>>;
  beforeAll(async () => { fixture = await createPasswordFixture({ passwordProvider: barrier.provider }); });
  afterAll(async () => { await fixture?.close(); });

  function post(org: PasswordTenant, path: string, payload: object, cookie?: string) {
    return fixture.app.inject({ method: 'POST', url: `/api/auth/${path}`, headers: passwordHeaders(org, cookie), payload });
  }
  async function registration(org: PasswordTenant, email: string, password = testPassword) {
    const response = await post(org, 'register/client', { name: 'Pessoa concorrente', email, password, ...registrationConfirmations });
    expect(response.statusCode).toBe(202);
    const mail = (await fixture.mail(org.orgId)).find(item => item.challengeId === response.json().challengeId)!;
    expect(mail?.code).toBeDefined();
    return { cookie: responseCookies(response), body: { challengeId: mail.challengeId, code: mail.code } };
  }
  async function resetToken(user: PasswordUser) {
    const before = new Set((await fixture.mail(user.orgId)).map(item => item.id));
    expect((await post(user, 'forgot-password', { email: user.email })).statusCode).toBe(202);
    const mail = (await fixture.mail(user.orgId)).find(item => !before.has(item.id))!;
    return passwordResetToken(mail);
  }
  async function aliases(user: PasswordUser) {
    const alias = { ...user, host: `race-${randomUUID()}.localhost` };
    await fixture.db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)', [alias.host, user.orgId]);
    return alias;
  }

  it('duas confirmações do mesmo código criam uma identidade e uma credencial', async () => {
    const org = await fixture.tenant(), email = `${randomUUID()}@example.test`;
    const pending = await registration(org, email);
    const results = await Promise.all([post(org, 'verify-email', pending.body, pending.cookie), post(org, 'verify-email', pending.body, pending.cookie)]);
    expect(results.map(item => item.statusCode).sort()).toEqual([204, 400]);
    expect((await fixture.db.query('SELECT id FROM users WHERE org_id=$1 AND email=$2', [org.orgId, email])).rowCount).toBe(1);
    expect((await fixture.db.query('SELECT user_id FROM password_credentials WHERE org_id=$1', [org.orgId])).rowCount).toBe(1);
    expect((await fixture.db.query('SELECT id FROM sessions WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT user_id FROM wallets WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
  });

  it('cadastros concorrentes nos aliases não sobrescrevem a senha vencedora', async () => {
    const org = await fixture.tenant(), email = `${randomUUID()}@example.test`;
    const alias = { ...org, host: `signup-${randomUUID()}.localhost` };
    await fixture.db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)', [alias.host, org.orgId]);
    const a = await registration(org, email), b = await registration(alias, email, replacementPassword);
    const results = await Promise.all([post(org, 'verify-email', a.body, a.cookie), post(alias, 'verify-email', b.body, b.cookie)]);
    expect(results.map(item => item.statusCode).sort()).toEqual([204, 400]);
    const winner = results[0].statusCode === 204 ? testPassword : replacementPassword;
    const loser = results[0].statusCode === 204 ? replacementPassword : testPassword;
    expect((await post(org, 'login', { email, password: winner })).statusCode).toBe(200);
    expect((await post(org, 'login', { email, password: loser })).statusCode).toBe(401);
    expect((await fixture.db.query('SELECT id FROM users WHERE org_id=$1', [org.orgId])).rowCount).toBe(1);
    expect((await fixture.db.query('SELECT revision FROM password_credentials WHERE org_id=$1', [org.orgId])).rows)
      .toEqual([{ revision: 1 }]);
  });

  it('login que validou o hash antigo não cria sessão depois de um reset confirmado', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword });
    const token = await resetToken(user), gate = barrier.hold('verify');
    const pending = post(user, 'login', { email: user.email, password: testPassword }).then(response => response);
    try {
      await gate.reached;
      const reset = await post(user, 'reset-password', { token, password: replacementPassword });
      expect(reset.statusCode, reset.body).toBe(204);
      gate.release();
      expect((await pending).statusCode).toBe(401);
      expect((await fixture.db.query('SELECT id FROM sessions WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
      expect((await fixture.db.query('SELECT user_id FROM wallets WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
      expect((await fixture.db.query('SELECT revision FROM password_credentials WHERE user_id=$1', [user.userId])).rows[0].revision).toBe(2);
      expect((await post(user, 'login', { email: user.email, password: replacementPassword })).statusCode).toBe(200);
    } finally { gate.release(); await pending.catch(() => {}); }
  });

  it('reset simultâneo do mesmo token tem um vencedor e um único incremento de revisão', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword }), token = await resetToken(user);
    const results = await Promise.all([
      post(user, 'reset-password', { token, password: replacementPassword }),
      post(user, 'reset-password', { token, password: replacementPassword }),
    ]);
    expect(results.map(item => item.statusCode).sort()).toEqual([204, 400]);
    expect((await fixture.db.query('SELECT revision FROM password_credentials WHERE user_id=$1', [user.userId])).rows[0].revision).toBe(2);
    expect((await fixture.db.query("SELECT id FROM audit_events WHERE actor_user_id=$1 AND event_type='password_reset'", [user.userId])).rowCount).toBe(1);
    expect((await fixture.db.query('SELECT id FROM sessions WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
  });

  it('reset lento em outro alias não sobrescreve revisão mais nova nem reaproveita token irmão', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword }), alias = await aliases(user);
    const first = await resetToken(user), second = await resetToken(alias);
    const gate = barrier.hold('hash');
    const pending = post(user, 'reset-password', { token: first, password: testPassword }).then(response => response);
    try {
      await gate.reached;
      expect((await post(alias, 'reset-password', { token: second, password: replacementPassword })).statusCode).toBe(204);
      gate.release();
      expect((await pending).statusCode).toBe(400);
      expect((await fixture.db.query('SELECT revision FROM password_credentials WHERE user_id=$1', [user.userId])).rows[0].revision).toBe(2);
      expect((await post(user, 'login', { email: user.email, password: testPassword })).statusCode).toBe(401);
      expect((await post(user, 'login', { email: user.email, password: replacementPassword })).statusCode).toBe(200);
    } finally { gate.release(); await pending.catch(() => {}); }
  });

  it('logout durante verificação da senha atual impede change-password', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword });
    const cookie = await fixture.seedSession(user), gate = barrier.hold('verify');
    const pending = post(user, 'change-password', { currentPassword: testPassword, newPassword: replacementPassword }, cookie).then(response => response);
    try {
      await gate.reached;
      expect((await post(user, 'logout', {}, cookie)).statusCode).toBe(204);
      gate.release();
      expect((await pending).statusCode).toBe(401);
      expect((await fixture.db.query('SELECT revision FROM password_credentials WHERE user_id=$1', [user.userId])).rows[0].revision).toBe(1);
    } finally { gate.release(); await pending.catch(() => {}); }
  });

  it.each(['user', 'organization', 'user_privacy', 'org_privacy', 'realm', 'email'] as const)(
    'login relê %s alterado depois do hash, antes de emitir sessão', async reason => {
      const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword }), gate = barrier.hold('verify');
      const pending = post(user, 'login', { email: user.email, password: testPassword }).then(response => response);
      try {
        await gate.reached;
        if (reason === 'user') await fixture.db.query("UPDATE users SET status='suspended' WHERE id=$1", [user.userId]);
        else if (reason === 'organization') await fixture.db.query("UPDATE orgs SET status='suspended' WHERE id=$1", [user.orgId]);
        else if (reason === 'user_privacy') await fixture.db.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1', [user.userId]);
        else if (reason === 'org_privacy') await fixture.db.query('UPDATE orgs SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1', [user.orgId]);
        else if (reason === 'realm') await fixture.db.query("UPDATE orgs SET kind='partner' WHERE id=$1", [user.orgId]);
        else await fixture.db.query('UPDATE users SET email=$2 WHERE id=$1', [user.userId, `${randomUUID()}@example.test`]);
        gate.release();
        expect((await pending).statusCode).toBe(401);
        expect((await fixture.db.query('SELECT id FROM sessions WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
        expect((await fixture.db.query('SELECT user_id FROM wallets WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
      } finally { gate.release(); await pending.catch(() => {}); }
    },
  );

  it('mudança de papel durante hash usa o papel atual e não concede crédito de aluno removido', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword }), gate = barrier.hold('verify');
    const pending = post(user, 'login', { email: user.email, password: testPassword }).then(response => response);
    try {
      await gate.reached;
      await fixture.db.query("UPDATE users SET roles=ARRAY['teacher'] WHERE id=$1", [user.userId]);
      gate.release();
      const response = await pending;
      expect(response.statusCode, response.body).toBe(200);
      const state = await fixture.app.inject({ method: 'GET', url: '/api/auth/session', headers: passwordHeaders(user, responseCookies(response)) });
      expect(state.json().user.roles).toEqual(['teacher']);
      expect((await fixture.db.query('SELECT user_id FROM wallets WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
    } finally { gate.release(); await pending.catch(() => {}); }
  });

  it('cadastro para conta existente não emite desafio se o e-mail mudar durante o hash', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword }), gate = barrier.hold('hash');
    const pending = post(user, 'register/mentor', {
      name: 'Outro nome', email: user.email, password: replacementPassword, ...registrationConfirmations,
    }).then(response => response);
    try {
      await gate.reached;
      const renamed = `${randomUUID()}@example.test`;
      await fixture.db.query('UPDATE users SET email=$2 WHERE id=$1', [user.userId, renamed]);
      gate.release();
      expect((await pending).statusCode).toBe(202);
      expect(await fixture.mail(user.orgId)).toHaveLength(0);
      expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE org_id=$1', [user.orgId])).rowCount).toBe(0);
      expect((await fixture.db.query('SELECT id,email,roles FROM users WHERE org_id=$1', [user.orgId])).rows)
        .toEqual([{ id: user.userId, email: renamed, roles: ['student'] }]);
    } finally { gate.release(); await pending.catch(() => {}); }
  });

  it('logout não retém sessão enquanto aguarda lock da identidade, evitando inversão com reset', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword });
    const cookie = await fixture.seedSession(user), blocker = await fixture.db.pool.connect();
    let logout: Promise<Awaited<ReturnType<typeof post>>> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.userId]);
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      logout = post(user, 'logout', {}, cookie).then(response => response);
      await expect.poll(async () => Number((await fixture.db.query(`SELECT count(*) AS total FROM pg_stat_activity
        WHERE $1=ANY(pg_blocking_pids(pid))`, [pid])).rows[0].total), { timeout: 3000, interval: 10 }).toBe(1);
      // A reset/suspension holds the user before revoking sessions. Logout must not
      // hold a session while waiting for that user, or these two statements deadlock.
      await blocker.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1', [user.userId]);
      await blocker.query('COMMIT');
      expect((await logout).statusCode).toBe(204);
      expect((await fixture.db.query('SELECT id FROM sessions WHERE user_id=$1 AND revoked_at IS NULL', [user.userId])).rowCount).toBe(0);
    } finally {
      await blocker.query('ROLLBACK'); blocker.release();
      await logout?.catch(() => {});
    }
  });

  it('logout aguardando a organização permanece idempotente depois da suspensão', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword });
    const cookie = await fixture.seedSession(user), blocker = await fixture.db.pool.connect();
    let pending: Promise<Awaited<ReturnType<typeof post>>> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM orgs WHERE id=$1 FOR UPDATE', [user.orgId]);
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending = post(user, 'logout', {}, cookie).then(response => response);
      await expect.poll(async () => (await fixture.db.query<{ waiting: boolean }>(`SELECT EXISTS(
        SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting`, [pid])).rows[0].waiting,
      { timeout: 3000, interval: 10 }).toBe(true);
      await blocker.query("UPDATE orgs SET status='suspended' WHERE id=$1", [user.orgId]);
      await blocker.query('COMMIT');
      expect((await pending).statusCode).toBe(204);
      expect((await post(user, 'logout', {}, cookie)).statusCode).toBe(204);
      expect((await fixture.db.query('SELECT id FROM sessions WHERE user_id=$1 AND revoked_at IS NULL', [user.userId])).rowCount).toBe(0);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); await pending?.catch(() => {}); }
  });
});
