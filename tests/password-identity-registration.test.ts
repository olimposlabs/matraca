import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { defaultOperationPolicy } from '../server/operation-policy.js';
import { createPasswordFixture, passwordHeaders, responseCookies, testPassword, replacementPassword, registrationConfirmations,
  type PasswordTenant } from './password-identity-fixture.js';

describe('AV02: cadastro e confirmação por código no modo de senha', () => {
  let fixture: Awaited<ReturnType<typeof createPasswordFixture>>;
  beforeAll(async () => { fixture = await createPasswordFixture(); });
  afterAll(async () => { await fixture?.close(); });

  function post(org: PasswordTenant, path: string, payload: object, cookie?: string) {
    return fixture.app.inject({ method: 'POST', url: `/api/auth/${path}`, headers: passwordHeaders(org, cookie), payload });
  }
  async function registration(role = 'client', org?: PasswordTenant, email = `${randomUUID()}@example.test`) {
    const target = org ?? await fixture.tenant();
    const response = await post(target, `register/${role}`, {
      name: 'Pessoa em confirmação', email, password: testPassword, ...registrationConfirmations,
    });
    expect(response.statusCode, response.body).toBe(202);
    const challengeId = response.json<{ challengeId: string }>().challengeId;
    const mail = (await fixture.mail(target.orgId)).find(item => item.challengeId === challengeId);
    expect(mail).toBeDefined();
    expect(mail!.code).toMatch(/^\d{8}$/u);
    return { org: target, email: email.trim().toLowerCase(), challengeId, mail: mail!, cookie: responseCookies(response), response };
  }

  it('constrói apenas entrada por senha e retira os comandos de magic link', async () => {
    const defaultApp = await createApp({ databaseUrl: fixture.databaseUrl, storageRoot: fixture.storage.root });
    try {
      const response = await defaultApp.inject({ method: 'POST', url: '/api/auth/request',
        headers: passwordHeaders(fixture.org), payload: { email: 'inexistente@example.test' } });
      expect(response.statusCode).toBe(404);
      const login = await defaultApp.inject({method:'POST',url:'/api/auth/login',headers:passwordHeaders(fixture.org),payload:{email:'inexistente@example.test',password:testPassword}});
      expect(login.statusCode).toBe(401);
      for (const path of ['register', 'request', 'preview', 'consume']) {
        const denied = await post(fixture.org, path, { name: 'Pessoa', email: 'inexistente@example.test', token: 'a'.repeat(43) });
        expect(denied.statusCode).toBe(404);
      }
      const navigation = await fixture.app.inject({ method: 'GET', url: '/api/auth/consume?token=' + 'a'.repeat(43), headers: { host: fixture.org.host } });
      expect(navigation.statusCode).toBe(303);
      expect(navigation.headers.location).toBe('/login/confirm');
      expect(navigation.headers['set-cookie']).toBeUndefined();
    } finally { await defaultApp.close(); }
  });

  it('guarda apenas desafio até comprovar o e-mail e não retorna senha, código ou hash', async () => {
    const start = await registration('client', undefined, `  CLIENTE-${randomUUID()}@EXAMPLE.TEST  `);
    expect((await fixture.db.query('SELECT id FROM users WHERE org_id=$1', [start.org.orgId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT user_id FROM wallets WHERE org_id=$1', [start.org.orgId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT user_id FROM password_credentials WHERE org_id=$1', [start.org.orgId])).rowCount).toBe(0);
    const challenge = (await fixture.db.query(`SELECT user_id,purpose,recipient,registration_role,pending_password_hash,secret_hash,intent_hash
      FROM identity_challenges WHERE id=$1`, [start.challengeId])).rows[0];
    expect(challenge).toMatchObject({ user_id: null, purpose: 'registration', recipient: start.email, registration_role: 'student' });
    expect(challenge.pending_password_hash).toMatch(/^\$argon2id\$/u);
    expect(challenge.secret_hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(challenge.intent_hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(start.response.body).not.toContain(testPassword);
    expect(start.response.body).not.toContain(start.mail.code);
    expect(start.response.body).not.toContain(challenge.pending_password_hash);
    expect(start.mail).toMatchObject({ purpose: 'registration', hostname: start.org.host, to: start.email });
    expect(start.mail.link).toBeUndefined();
    expect(start.mail.userId).toBeUndefined();
    const confirmed = await post(start.org, 'verify-email', { challengeId: start.challengeId, code: start.mail.code }, start.cookie);
    expect(confirmed.statusCode, confirmed.body).toBe(204);
    expect((await fixture.db.query('SELECT roles,status FROM users WHERE org_id=$1', [start.org.orgId])).rows)
      .toEqual([{ roles: ['student'], status: 'invited' }]);
    expect((await fixture.db.query('SELECT revision FROM password_credentials WHERE org_id=$1', [start.org.orgId])).rows)
      .toEqual([{ revision: 1 }]);
    expect((await fixture.db.query('SELECT id FROM sessions WHERE org_id=$1', [start.org.orgId])).rowCount).toBe(0);
    expect((await post(start.org, 'login', { email: start.email, password: testPassword })).statusCode).toBe(200);
    expect((await fixture.db.query('SELECT status FROM users WHERE org_id=$1', [start.org.orgId])).rows[0].status).toBe('active');
    expect((await post(start.org, 'verify-email', { challengeId: start.challengeId, code: start.mail.code }, start.cookie)).statusCode).toBe(400);
  });

  it('confirma mentor com candidatura draft sem papel escolar, carteira ou aprovação', async () => {
    const start = await registration('mentor');
    expect((await post(start.org, 'verify-email', { challengeId: start.challengeId, code: start.mail.code }, start.cookie)).statusCode).toBe(204);
    const user = (await fixture.db.query('SELECT id,roles FROM users WHERE org_id=$1', [start.org.orgId])).rows[0];
    expect(user.roles).toEqual(['mentor']);
    expect((await fixture.db.query('SELECT status,revision FROM mentor_applications WHERE user_id=$1', [user.id])).rows)
      .toEqual([{ status: 'draft', revision: 1 }]);
    expect((await fixture.db.query('SELECT user_id FROM teacher_profiles WHERE org_id=$1', [start.org.orgId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT user_id FROM wallets WHERE org_id=$1', [start.org.orgId])).rowCount).toBe(0);
  });

  it('código exige a intenção do navegador e o host original, inclusive entre aliases', async () => {
    const start = await registration();
    const alias = `alias-${randomUUID()}.localhost`;
    await fixture.db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)', [alias, start.org.orgId]);
    const body = { challengeId: start.challengeId, code: start.mail.code };
    expect((await post(start.org, 'verify-email', body)).statusCode).toBe(400);
    expect((await post(start.org, 'verify-email', body, 'matraca_registration_intent=incorreto')).statusCode).toBe(400);
    expect((await post({ ...start.org, host: alias }, 'verify-email', body, start.cookie)).statusCode).toBe(400);
    expect((await fixture.db.query('SELECT id FROM users WHERE org_id=$1', [start.org.orgId])).rowCount).toBe(0);
    expect((await post(start.org, 'verify-email', body, start.cookie)).statusCode).toBe(204);
  });

  it('tentativas erradas persistem após erro e esgotam o código sem criar a conta', async () => {
    const start = await registration();
    const wrong = start.mail.code === '00000000' ? '11111111' : '00000000';
    for (let count = 1; count <= 5; count++) {
      expect((await post(start.org, 'verify-email', { challengeId: start.challengeId, code: wrong }, start.cookie)).statusCode).toBe(400);
      expect((await fixture.db.query('SELECT attempts FROM identity_challenges WHERE id=$1', [start.challengeId])).rows[0].attempts).toBe(count);
    }
    expect((await post(start.org, 'verify-email', { challengeId: start.challengeId, code: start.mail.code }, start.cookie)).statusCode).toBe(400);
    expect((await fixture.db.query('SELECT id FROM users WHERE org_id=$1', [start.org.orgId])).rowCount).toBe(0);
  });

  it('desafio expirado não confirma e reenvio não torna o código antigo reutilizável', async () => {
    const start = await registration();
    await fixture.db.query("UPDATE identity_challenges SET created_at=clock_timestamp()-interval '2 minutes' WHERE id=$1", [start.challengeId]);
    const resent = await post(start.org, 'resend-code', { challengeId: start.challengeId }, start.cookie);
    expect(resent.statusCode, resent.body).toBe(202);
    const replacement = (await fixture.mail(start.org.orgId)).find(item => item.challengeId === resent.json().challengeId);
    expect(replacement?.code).toMatch(/^\d{8}$/u);
    expect((await post(start.org, 'verify-email', { challengeId: start.challengeId, code: start.mail.code }, start.cookie)).statusCode).toBe(400);
    await fixture.db.query(`UPDATE identity_challenges SET created_at=clock_timestamp()-interval '30 minutes',
      expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1`, [replacement!.challengeId]);
    expect((await post(start.org, 'verify-email', { challengeId: replacement!.challengeId, code: replacement!.code }, responseCookies(resent) || start.cookie)).statusCode).toBe(400);
    expect((await fixture.db.query('SELECT id FROM users WHERE org_id=$1', [start.org.orgId])).rowCount).toBe(0);
  });

  it('reenvio preserva tentativas já gastas e cooldown não perde a confirmação pendente', async () => {
    const start = await registration();
    const early = await post(start.org, 'resend-code', { challengeId: start.challengeId }, start.cookie);
    expect(early.statusCode).toBe(202);
    expect(early.json().challengeId).toBe(start.challengeId);
    expect(await fixture.mail(start.org.orgId)).toHaveLength(1);
    const wrong = start.mail.code === '00000000' ? '11111111' : '00000000';
    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await post(start.org, 'verify-email', { challengeId: start.challengeId, code: wrong }, start.cookie)).statusCode).toBe(400);
    }
    await fixture.db.query("UPDATE identity_challenges SET created_at=clock_timestamp()-interval '2 minutes' WHERE id=$1", [start.challengeId]);
    const resent = await post(start.org, 'resend-code', { challengeId: start.challengeId }, start.cookie);
    expect(resent.statusCode).toBe(202);
    const next = (await fixture.mail(start.org.orgId)).find(item => item.challengeId === resent.json().challengeId)!;
    expect(next?.code).toBeDefined();
    expect((await fixture.db.query('SELECT attempts FROM identity_challenges WHERE id=$1', [next.id])).rows[0].attempts).toBe(3);
    const nextWrong = next.code === '00000000' ? '11111111' : '00000000';
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await post(start.org, 'verify-email', { challengeId: next.id, code: nextWrong }, responseCookies(resent))).statusCode).toBe(400);
    }
    expect((await post(start.org, 'verify-email', { challengeId: next.id, code: next.code }, responseCookies(resent))).statusCode).toBe(400);
    expect((await fixture.db.query('SELECT id FROM users WHERE org_id=$1', [start.org.orgId])).rowCount).toBe(0);
  });

  it('reenvios durante o cooldown não esgotam a entrega permitida depois dele', async () => {
    const start = await registration();
    const wrong = start.mail.code === '00000000' ? '11111111' : '00000000';
    expect((await post(start.org, 'verify-email', { challengeId: start.challengeId, code: wrong }, start.cookie)).statusCode).toBe(400);
    const attemptsBefore = (await fixture.db.query('SELECT coalesce(sum(attempts),0)::int AS total FROM auth_rate_limits')).rows[0].total as number;
    for (let resend = 0; resend < 4; resend++) {
      const early = await post(start.org, 'resend-code', { challengeId: start.challengeId }, start.cookie);
      expect(early.statusCode).toBe(202);
      expect(early.json().challengeId).toBe(start.challengeId);
      expect(responseCookies(early) || start.cookie).toBe(start.cookie);
      expect((await fixture.db.query('SELECT coalesce(sum(attempts),0)::int AS total FROM auth_rate_limits')).rows[0].total)
        .toBeGreaterThanOrEqual(attemptsBefore + resend + 1);
    }
    expect(await fixture.mail(start.org.orgId)).toHaveLength(1);
    expect((await fixture.db.query('SELECT id,attempts,revoked_at FROM identity_challenges WHERE org_id=$1', [start.org.orgId])).rows)
      .toEqual([{ id: start.challengeId, attempts: 1, revoked_at: null }]);
    await fixture.db.query("UPDATE identity_challenges SET created_at=clock_timestamp()-interval '2 minutes' WHERE id=$1", [start.challengeId]);
    const resent = await post(start.org, 'resend-code', { challengeId: start.challengeId }, start.cookie);
    expect(resent.statusCode).toBe(202);
    const nextId = resent.json<{ challengeId: string }>().challengeId;
    expect(nextId).not.toBe(start.challengeId);
    const messages = await fixture.mail(start.org.orgId);
    expect(messages).toHaveLength(2);
    const next = messages.find(item => item.challengeId === nextId);
    expect(next?.code).toMatch(/^\d{8}$/u);
    expect((await fixture.db.query('SELECT attempts FROM identity_challenges WHERE id=$1', [nextId])).rows)
      .toEqual([{ attempts: 1 }]);
    expect((await fixture.db.query('SELECT revoked_at IS NOT NULL AS revoked FROM identity_challenges WHERE id=$1', [start.challengeId])).rows)
      .toEqual([{ revoked: true }]);
    expect((await post(start.org, 'verify-email', { challengeId: nextId, code: next!.code }, responseCookies(resent))).statusCode).toBe(204);
  });

  it('reenvio suprimido preserva o desafio e a prova anteriores após o cooldown', async () => {
    const start = await registration();
    await fixture.db.query("UPDATE identity_challenges SET created_at=clock_timestamp()-interval '2 minutes' WHERE id=$1", [start.challengeId]);
    await fixture.db.query('INSERT INTO operation_policies(org_id,config) VALUES($1,$2)',
      [start.org.orgId, { ...defaultOperationPolicy, mailMode: 'suppressed' }]);
    const resent = await post(start.org, 'resend-code', { challengeId: start.challengeId }, start.cookie);
    expect(resent.statusCode).toBe(202);
    expect(resent.json().challengeId).toBe(start.challengeId);
    const continuedCookie = responseCookies(resent) || start.cookie;
    expect(continuedCookie).toBe(start.cookie);
    expect(await fixture.mail(start.org.orgId)).toHaveLength(1);
    expect((await fixture.db.query('SELECT id,revoked_at,consumed_at FROM identity_challenges WHERE org_id=$1', [start.org.orgId])).rows)
      .toEqual([{ id: start.challengeId, revoked_at: null, consumed_at: null }]);
    expect((await post(start.org, 'verify-email', { challengeId: start.challengeId, code: start.mail.code }, continuedCookie)).statusCode).toBe(204);
  });

  it('mantém a confirmação pendente quando o reenvio atinge o limite', async () => {
    const start = await registration();
    const body = { challengeId: start.challengeId };
    for (let count = 0; count < 10; count++) {
      const response = await post(start.org, 'resend-code', body, start.cookie);
      expect(response.statusCode).toBe(202);
      expect(response.json().challengeId).toBe(start.challengeId);
      expect(responseCookies(response)).toBe(start.cookie);
    }
    const limited = await post(start.org, 'resend-code', body, start.cookie);
    expect(limited.statusCode).toBe(202);
    expect(limited.json().challengeId).toBe(start.challengeId);
    expect(responseCookies(limited)).toBe('');
    expect(await fixture.mail(start.org.orgId)).toHaveLength(1);
    expect((await post(start.org, 'verify-email', { ...body, code: start.mail.code }, start.cookie)).statusCode).toBe(204);
  });

  it('cadastro repetido devolve resposta genérica sem sobrescrever credencial ou papel existente', async () => {
    const org = await fixture.tenant();
    const existing = await fixture.seedUser({ org, password: testPassword });
    const before = (await fixture.db.query('SELECT password_hash,revision FROM password_credentials WHERE user_id=$1', [existing.userId])).rows[0];
    const response = await post(org, 'register/mentor', {
      name: 'Nome invasor', email: existing.email, password: replacementPassword, ...registrationConfirmations,
    });
    expect(response.statusCode).toBe(202);
    expect(Object.keys(response.json()).sort()).toEqual(['challengeId', 'message']);
    expect((await fixture.mail(org.orgId))).toHaveLength(0);
    expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT password_hash,revision FROM password_credentials WHERE user_id=$1', [existing.userId])).rows[0]).toEqual(before);
    expect((await fixture.db.query('SELECT name,roles FROM users WHERE id=$1', [existing.userId])).rows[0])
      .toEqual({ name: 'Pessoa sintética', roles: ['student'] });
  });

  it('falha simulada de e-mail no cadastro não distingue conta existente e endereço novo', async () => {
    const org=await fixture.tenant(), existing=await fixture.seedUser({org,password:testPassword});
    await fixture.db.query('INSERT INTO operation_policies(org_id,config) VALUES($1,$2)',
      [org.orgId,{...defaultOperationPolicy,mailMode:'failure'}]);
    const results=[];
    for (const email of [existing.email,`${randomUUID()}@example.test`]) {
      results.push(await post(org,'register/client',{name:'Pessoa sintética',email,password:testPassword,...registrationConfirmations}));
    }
    expect(results.map(result=>result.statusCode)).toEqual([500,500]);
    expect(results[0].body).toBe(results[1].body);
    expect(await fixture.mail(org.orgId)).toHaveLength(0);
    expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE org_id=$1',[org.orgId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT revision FROM password_credentials WHERE user_id=$1',[existing.userId])).rows[0].revision).toBe(1);
  });

  it.each([{ roles: ['operator'] }, { orgId: randomUUID() }, { approved: true }, { password: 'curta' }])(
    'rejeita payload indevido antes de criar identidade: caso %#', async extra => {
      const org = await fixture.tenant();
      const response = await post(org, 'register/client', {
        name: 'Pessoa', email: `${randomUUID()}@example.test`, password: testPassword, ...registrationConfirmations, ...extra,
      });
      expect(response.statusCode).toBe(400);
      expect((await fixture.db.query('SELECT id FROM users WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
      expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
    },
  );

  it.each(['client', 'mentor'] as const)('exige ambas as confirmações literais antes de registrar %s', async role => {
    const org = await fixture.tenant();
    const existing = await fixture.seedUser({ org, password: testPassword });
    const newEmail = `${randomUUID()}@example.test`;
    const invalidConfirmations = [
      {},
      { pilotTermsAccepted: true },
      { adultConfirmed: true },
      { ...registrationConfirmations, adultConfirmed: false },
      { ...registrationConfirmations, pilotTermsAccepted: false },
      { ...registrationConfirmations, adultConfirmed: 'true' },
      { ...registrationConfirmations, pilotTermsAccepted: 1 },
    ];
    const errors = new Set<string>();
    for (const email of [newEmail, existing.email]) {
      for (const confirmations of invalidConfirmations) {
        const response = await post(org, `register/${role}`, {
          name: 'Pessoa sintética', email, password: testPassword, ...confirmations,
        });
        expect(response.statusCode).toBe(400);
        expect(responseCookies(response)).toBe('');
        errors.add(response.body);
      }
    }
    expect(errors.size).toBe(1);
    expect(await fixture.mail(org.orgId)).toHaveLength(0);
    expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT id FROM users WHERE org_id=$1', [org.orgId])).rows).toEqual([{ id: existing.userId }]);
  });

  it.each(['partner', 'backoffice'] as const)('não admite cadastro público em %s', async kind => {
    const org = await fixture.tenant(kind);
    const response = await post(org, 'register/client', {
      name: 'Pessoa', email: `${randomUUID()}@example.test`, password: testPassword, ...registrationConfirmations,
    });
    expect(response.statusCode).toBe(403);
    expect((await fixture.db.query('SELECT id FROM users WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
  });

  it('limita cadastros por origem mesmo variando o destinatário, sem revelar o bloqueio', async () => {
    const org = await fixture.tenant();
    const messages = new Set<string>();
    for (let attempt = 0; attempt < 13; attempt++) {
      const response = await fixture.app.inject({ method: 'POST', url: '/api/auth/register/client',
        headers: passwordHeaders(org), remoteAddress: '198.51.100.81',
        payload: { name: 'Pessoa sintética', email: `${randomUUID()}@example.test`, password: testPassword, ...registrationConfirmations } });
      expect(response.statusCode).toBe(202);
      messages.add(response.json().message);
    }
    expect(messages.size).toBe(1);
    expect(await fixture.mail(org.orgId)).toHaveLength(12);
    expect((await fixture.db.query('SELECT id FROM identity_challenges WHERE org_id=$1', [org.orgId])).rowCount).toBe(12);
    expect((await fixture.db.query('SELECT id FROM users WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
  });

  it('convite por código ativa a identidade existente preservando seu papel escolar', async () => {
    const org = await fixture.tenant('partner');
    const teacher = await fixture.seedUser({ org, roles: ['teacher'], status: 'invited' });
    const issued = await post(org, 'request-invitation', { email: teacher.email });
    expect(issued.statusCode, issued.body).toBe(202);
    const mail = (await fixture.mail(org.orgId)).find(item => item.challengeId === issued.json().challengeId)!;
    expect(mail?.purpose).toBe('invitation');
    const body = { challengeId: mail.challengeId, code: mail.code, password: testPassword };
    expect((await post(org, 'verify-email', { challengeId: mail.challengeId, code: mail.code }, responseCookies(issued))).statusCode).toBe(400);
    const activation = await post(org, 'activate-invitation', body, responseCookies(issued));
    expect(activation.statusCode, activation.body).toBe(204);
    expect((await fixture.db.query('SELECT id,status,roles FROM users WHERE org_id=$1', [org.orgId])).rows)
      .toEqual([{ id: teacher.userId, status: 'invited', roles: ['teacher'] }]);
    expect((await fixture.db.query('SELECT user_id FROM wallets WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
    expect((await fixture.db.query('SELECT id FROM sessions WHERE org_id=$1', [org.orgId])).rowCount).toBe(0);
    expect((await post(org, 'login', { email: teacher.email, password: testPassword })).statusCode).toBe(200);
    expect((await fixture.db.query('SELECT status FROM users WHERE id=$1', [teacher.userId])).rows[0].status).toBe('active');
    expect((await post(org, 'activate-invitation', body, responseCookies(issued))).statusCode).toBe(400);
  });
});
