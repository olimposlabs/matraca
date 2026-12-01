import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPasswordProvider } from '../server/passwords.js';
import { createPasswordFixture, passwordHeaders, passwordResetToken, responseCookies, testPassword,
  replacementPassword, registrationConfirmations, type PasswordTenant, type PasswordUser } from './password-identity-fixture.js';

describe('AV02: senha, recuperação, isolamento e abuso', () => {
  let fixture: Awaited<ReturnType<typeof createPasswordFixture>>;
  beforeAll(async () => { fixture = await createPasswordFixture(); });
  afterAll(async () => { await fixture?.close(); });

  function post(org: PasswordTenant, path: string, payload: object, cookie?: string, remoteAddress?: string) {
    return fixture.app.inject({ method: 'POST', url: `/api/auth/${path}`, headers: passwordHeaders(org, cookie), payload, remoteAddress });
  }
  function current(org: PasswordTenant, cookie: string) {
    return fixture.app.inject({ method: 'GET', url: '/api/auth/session', headers: passwordHeaders(org, cookie) });
  }
  async function resetMail(user: PasswordUser) {
    const before = new Set((await fixture.mail(user.orgId)).map(item => item.id));
    const response = await post(user, 'forgot-password', { email: user.email });
    expect(response.statusCode, response.body).toBe(202);
    expect(response.headers['set-cookie']).toBeUndefined();
    const mail = (await fixture.mail(user.orgId)).find(item => !before.has(item.id));
    expect(mail?.purpose).toBe('password_reset');
    return { mail: mail!, token: passwordResetToken(mail!) };
  }

  it('login normaliza e-mail, mantém cookies privados e concede crédito inicial uma vez', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword });
    const first = await post(user, 'login', { email: ` ${user.email.toUpperCase()} `, password: testPassword });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({ destination: '/app' });
    const cookie = responseCookies(first);
    expect(cookie).toMatch(/^matraca_session=/u);
    const attributes = String(first.headers['set-cookie']);
    expect(attributes).toContain('HttpOnly');
    expect(attributes).toContain('SameSite=Lax');
    expect(attributes).not.toContain('Domain=');
    expect((await current(user, cookie)).json().user.id).toBe(user.userId);
    const second = await post(user, 'login', { email: user.email, password: testPassword }, cookie);
    expect(second.statusCode).toBe(200);
    expect(responseCookies(second)).not.toBe(cookie);
    expect((await current(user, cookie)).statusCode).toBe(401);
    expect((await fixture.db.query('SELECT balance FROM wallets WHERE user_id=$1', [user.userId])).rows).toEqual([{ balance: 1 }]);
    expect((await fixture.db.query("SELECT id FROM wallet_entries WHERE user_id=$1 AND source='initial'", [user.userId])).rowCount).toBe(1);
  });

  it('credenciais e sessões não atravessam organizações com o mesmo e-mail', async () => {
    const email = `${randomUUID()}@example.test`;
    const direct = await fixture.seedUser({ org: await fixture.tenant(), email, password: testPassword });
    const partner = await fixture.seedUser({ org: await fixture.tenant('partner'), email, password: replacementPassword });
    const operator = await fixture.seedUser({ org: await fixture.tenant('backoffice'), email, roles: ['operator'], password: replacementPassword });
    const directLogin = await post(direct, 'login', { email, password: testPassword });
    expect(directLogin.statusCode).toBe(200);
    expect((await post(partner, 'login', { email, password: testPassword })).statusCode).toBe(401);
    expect((await current(partner, responseCookies(directLogin))).statusCode).toBe(401);
    expect((await post(partner, 'login', { email, password: replacementPassword })).statusCode).toBe(200);
    const central = await post(operator, 'login', { email, password: replacementPassword });
    expect(central.statusCode).toBe(200);
    expect(central.json()).toEqual({ destination: '/backoffice' });
    expect((await current(direct, responseCookies(central))).statusCode).toBe(401);
  });

  it('aliases usam a mesma credencial, mantendo cada sessão no host que a criou', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword });
    const alias = { ...user, host: `alias-${randomUUID()}.localhost` };
    await fixture.db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)', [alias.host, user.orgId]);
    const response = await post(alias, 'login', { email: user.email, password: testPassword });
    expect(response.statusCode).toBe(200);
    expect((await current(alias, responseCookies(response))).statusCode).toBe(200);
    expect((await current(user, responseCookies(response))).statusCode).toBe(401);
  });

  it('login inválido tem resposta genérica e as tentativas sobrevivem à falha', async () => {
    const org = await fixture.tenant(), active = await fixture.seedUser({ org, password: testPassword });
    const suspended = await fixture.seedUser({ org, password: testPassword });
    await fixture.db.query("UPDATE users SET status='suspended' WHERE id=$1", [suspended.userId]);
    const errors = new Set<string>();
    const before = Number((await fixture.db.query('SELECT COALESCE(sum(attempts),0) AS attempts FROM auth_rate_limits')).rows[0].attempts);
    for (const email of [active.email, suspended.email, `${randomUUID()}@example.test`]) {
      const response = await post(org, 'login', { email, password: replacementPassword });
      expect(response.statusCode).toBe(401);
      expect(response.headers['set-cookie']).toBeUndefined();
      errors.add(response.body);
    }
    expect(errors.size).toBe(1);
    const after = Number((await fixture.db.query('SELECT COALESCE(sum(attempts),0) AS attempts FROM auth_rate_limits')).rows[0].attempts);
    expect(after).toBeGreaterThan(before);
    expect((await fixture.db.query('SELECT id FROM sessions WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
  });

  it('limita tentativas de login sem permitir burlar a origem por cabeçalho livre', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword });
    for (let attempt = 0; attempt < 10; attempt++) {
      const response = await fixture.app.inject({ method: 'POST', url: '/api/auth/login',
        headers: { ...passwordHeaders(user), 'x-forwarded-for': `203.0.113.${attempt + 1}`, 'x-matraca-dev-address': `203.0.113.${attempt + 1}` },
        payload: { email: user.email, password: replacementPassword }, remoteAddress: '198.51.100.41' });
      expect(response.statusCode).toBe(401);
    }
    const blocked = await post(user, 'login', { email: user.email, password: testPassword }, undefined, '198.51.100.41');
    expect(blocked.statusCode).toBe(429);
    expect((await fixture.db.query('SELECT id FROM sessions WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
  });

  it('trocar IP ou alias não reinicia a cota de login da identidade', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword });
    const alias = { ...user, host: `limited-${randomUUID()}.localhost` };
    await fixture.db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)', [alias.host, user.orgId]);
    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await post(user, 'login', { email: user.email, password: replacementPassword }, undefined, `203.0.113.${attempt + 1}`)).statusCode).toBe(401);
    }
    expect((await post(alias, 'login', { email: user.email, password: testPassword }, undefined, '198.51.100.90')).statusCode).toBe(429);
    expect((await post(user, 'forgot-password', { email: user.email }, undefined, '198.51.100.90')).statusCode).toBe(202);
    expect((await fixture.mail(user.orgId))).toHaveLength(1);
    expect((await fixture.db.query('SELECT id FROM sessions WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
  });

  it('forgot-password não enumera conta ausente, suspensa ou disponível', async () => {
    const org = await fixture.tenant(), active = await fixture.seedUser({ org, password: testPassword });
    const suspended = await fixture.seedUser({ org });
    await fixture.db.query("UPDATE users SET status='suspended' WHERE id=$1", [suspended.userId]);
    const bodies = new Set<string>();
    for (const email of [active.email, suspended.email, `${randomUUID()}@example.test`]) {
      const response = await post(org, 'forgot-password', { email });
      expect(response.statusCode).toBe(202);
      expect(Object.keys(response.json())).toEqual(['message']);
      expect(response.headers['set-cookie']).toBeUndefined();
      bodies.add(response.body);
    }
    expect(bodies.size).toBe(1);
    const mail = await fixture.mail(org.orgId);
    expect(mail).toHaveLength(1);
    expect(mail[0].to).toBe(active.email);
    expect(mail[0].code).toBeUndefined();
  });

  it('reset é de uso único, não autentica, revoga aliases e preserva outro tenant', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword });
    const alias = { ...user, host: `reset-alias-${randomUUID()}.localhost` };
    await fixture.db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)', [alias.host, user.orgId]);
    const other = await fixture.seedUser({ org: await fixture.tenant('partner'), email: user.email, password: testPassword });
    const mainCookie = await fixture.seedSession(user), aliasCookie = await fixture.seedSession(alias), otherCookie = await fixture.seedSession(other);
    const rawLegacy = randomBytes(32).toString('base64url');
    await fixture.db.query(`INSERT INTO auth_tokens(org_id,user_id,hostname,token_hash,purpose,expires_at)
      VALUES($1,$2,$3,$4,'login',clock_timestamp()+interval '15 minutes')`,
    [user.orgId, user.userId, user.host, createHash('sha256').update(rawLegacy).digest('hex')]);
    const { mail, token } = await resetMail(user);
    expect(new URL(mail.link!).search).toBe('');
    expect((await post(alias, 'reset-password', { token, password: replacementPassword })).statusCode).toBe(400);
    const before = (await fixture.db.query('SELECT revision FROM password_credentials WHERE user_id=$1', [user.userId])).rows[0].revision;
    const reset = await post(user, 'reset-password', { token, password: replacementPassword }, mainCookie);
    expect(reset.statusCode, reset.body).toBe(204);
    expect(responseCookies(reset)).not.toMatch(/matraca_session=[A-Za-z0-9_-]{43}/u);
    expect((await current(user, mainCookie)).statusCode).toBe(401);
    expect((await current(alias, aliasCookie)).statusCode).toBe(401);
    expect((await current(other, otherCookie)).statusCode).toBe(200);
    expect((await fixture.db.query('SELECT id FROM auth_tokens WHERE user_id=$1 AND used_at IS NULL', [user.userId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT revision FROM password_credentials WHERE user_id=$1', [user.userId])).rows[0].revision).toBe(before + 1);
    expect((await fixture.db.query('SELECT user_id FROM wallets WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
    expect((await post(user, 'reset-password', { token, password: testPassword })).statusCode).toBe(400);
    expect((await post(user, 'login', { email: user.email, password: testPassword })).statusCode).toBe(401);
    expect((await post(user, 'login', { email: user.email, password: replacementPassword })).statusCode).toBe(200);
  });

  it('GET e token expirado não redefinem senha nem consomem o desafio', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword });
    const { mail, token } = await resetMail(user);
    const opened = await fixture.app.inject({ method: 'GET', url: `/api/auth/reset-password?token=${token}`, headers: { host: user.host } });
    expect(opened.statusCode).toBe(404);
    expect((await fixture.db.query('SELECT consumed_at FROM identity_challenges WHERE id=$1', [mail.id])).rows[0].consumed_at).toBeNull();
    await fixture.db.query("UPDATE identity_challenges SET created_at=clock_timestamp()-interval '30 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [mail.id]);
    expect((await post(user, 'reset-password', { token, password: replacementPassword })).statusCode).toBe(400);
    expect((await fixture.db.query('SELECT revision FROM password_credentials WHERE user_id=$1', [user.userId])).rows[0].revision).toBe(1);
  });

  it('recuperação estabelece primeira senha sem aceitar convite ou conceder saldo', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), status: 'invited' });
    const { token } = await resetMail(user);
    expect((await post(user, 'reset-password', { token, password: testPassword })).statusCode).toBe(204);
    expect((await fixture.db.query('SELECT status FROM users WHERE id=$1', [user.userId])).rows[0].status).toBe('invited');
    expect((await fixture.db.query('SELECT id FROM sessions WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT user_id FROM wallets WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
    expect((await post(user, 'login', { email: user.email, password: testPassword })).statusCode).toBe(200);
    expect((await fixture.db.query('SELECT status FROM users WHERE id=$1', [user.userId])).rows[0].status).toBe('active');
  });

  it('troca autenticada exige senha atual e encerra as sessões anteriores', async () => {
    const user = await fixture.seedUser({ org: await fixture.tenant(), password: testPassword });
    const cookie = await fixture.seedSession(user), second = await fixture.seedSession(user);
    expect((await post(user, 'change-password', { currentPassword: replacementPassword, newPassword: replacementPassword }, cookie)).statusCode).toBe(401);
    expect((await fixture.db.query('SELECT revision FROM password_credentials WHERE user_id=$1', [user.userId])).rows[0].revision).toBe(1);
    expect((await post(user, 'change-password', { currentPassword: testPassword, newPassword: replacementPassword })).statusCode).toBe(401);
    const changed = await post(user, 'change-password', { currentPassword: testPassword, newPassword: replacementPassword }, cookie);
    expect(changed.statusCode, changed.body).toBe(204);
    expect((await current(user, cookie)).statusCode).toBe(401);
    expect((await current(user, second)).statusCode).toBe(401);
    expect((await fixture.db.query('SELECT revision FROM password_credentials WHERE user_id=$1', [user.userId])).rows[0].revision).toBe(2);
    expect((await post(user, 'login', { email: user.email, password: replacementPassword })).statusCode).toBe(200);
  });

  it('origem ausente de prova ou divergente não inicia cadastro, login ou reset', async () => {
    const org = await fixture.tenant();
    const email = 'sintetico@example.test';
    const registration = { email, name: 'Pessoa', password: testPassword, ...registrationConfirmations };
    const requests = [
      ['register/client', registration],
      ['register/mentor', registration],
      ['login', { email, password: testPassword }],
      ['forgot-password', { email }],
      ['reset-password', { token: 'a'.repeat(43), password: testPassword }],
    ] as const;
    for (const [path, payload] of requests) {
      for (const headers of [{ host: org.host }, { ...passwordHeaders(org), origin: 'http://outra.localhost' }]) {
        const response = await fixture.app.inject({ method: 'POST', url: `/api/auth/${path}`, headers, payload });
        expect(response.statusCode).toBe(403);
      }
    }
    expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
  });
});

it('falha inesperada do provider não vaza detalhes nem cria sessão', async () => {
  const real = createPasswordProvider();
  const fixture = await createPasswordFixture({ passwordProvider: { ...real, verify: async () => { throw new Error('segredo-interno-sintetico'); } } });
  try {
    const user = await fixture.seedUser({ password: testPassword });
    const response = await fixture.app.inject({ method: 'POST', url: '/api/auth/login', headers: passwordHeaders(user),
      payload: { email: user.email, password: testPassword } });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('segredo-interno-sintetico');
    expect((await fixture.db.query('SELECT id FROM sessions WHERE user_id=$1', [user.userId])).rowCount).toBe(0);
  } finally { await fixture.close(); }
});
