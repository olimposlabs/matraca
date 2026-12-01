import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { testDatabaseUrl } from '../server/local-database-config.js';
import { createDatabase } from '../server/db.js';
import { createPasswordProvider } from '../server/passwords.js';
import { registrationConfirmations, testPassword } from './password-identity-fixture.js';
import { clientAddressHeader, clientProofHeader, signDevAddress } from '../server/request-origin.js';

const hosts = ['localhost', 'parceiro.localhost', 'empresa.localhost', 'backoffice.localhost'] as const;
type Host = typeof hosts[number];
const orgIds = new Map<Host, string>(hosts.map(host => [host, randomUUID()]));
const headers = (host: string) => ({ host, origin: `http://${host}`, 'x-matraca-request': '1' });
interface Mail { challengeId: string; code?: string; link: string; to: string; orgId: string; hostname: string }

/** All application writes use a random PostgreSQL schema and a private temp directory. */
describe('identidade isolada por organização e host', () => {
  let app: FastifyInstance;
  let controlDb: ReturnType<typeof createDatabase>;
  let db: ReturnType<typeof createDatabase>;
  let databaseUrl: string;
  let root: string;
  const provider = createPasswordProvider();
  let encoded: string;
  const schema = `identity_test_${randomUUID().replaceAll('-', '')}`;

  beforeAll(async () => {
    encoded = await provider.hash(testPassword);
    root = await mkdtemp(join(tmpdir(), 'matraca-identity-'));
    const baseUrl = testDatabaseUrl();
    controlDb = createDatabase(baseUrl);
    await controlDb.query(`CREATE SCHEMA ${schema}`);
    const isolatedUrl = new URL(baseUrl);
    isolatedUrl.searchParams.set('options', `-c search_path=${schema}`);
    databaseUrl = isolatedUrl.toString();
    db = createDatabase(databaseUrl);
    const migrations = new URL('../server/migrations/', import.meta.url);
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(name, migrations), 'utf8'));
    }
    for (const [index, host] of hosts.entries()) {
      await db.query('INSERT INTO orgs (id,slug,name,kind) VALUES ($1,$2,$3,$4)', [
        orgIds.get(host), `test-org-${index}`, `Organização teste ${index}`,
        index === 0 ? 'matraca' : index === 3 ? 'backoffice' : 'partner',
      ]);
      await db.query('INSERT INTO domains (hostname,org_id) VALUES ($1,$2)', [host, orgIds.get(host)]);
    }
    app = await createApp({ databaseUrl, storageRoot: join(root, 'objects') });
  });

  beforeEach(async () => { await db.query('DELETE FROM auth_rate_limits'); });

  afterAll(async () => {
    await app?.close();
    await db?.close();
    if (controlDb) {
      try { await controlDb.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
      finally { await controlDb.close(); }
    }
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function user(host: Host, options: { email?: string; roles?: string[]; status?: string } = {}) {
    const id = randomUUID();
    const email = options.email ?? `${randomUUID()}@example.test`;
    await db.query('INSERT INTO users (id,org_id,email,name,roles,status) VALUES ($1,$2,$3,$4,$5,$6)', [
      id, orgIds.get(host), email, 'Pessoa de teste', options.roles ?? ['student'], options.status ?? 'active',
    ]);
    if (options.status !== 'suspended') await db.query(`INSERT INTO password_credentials(org_id,user_id,password_hash,email_verified_at)
      VALUES($1,$2,$3,clock_timestamp())`, [orgIds.get(host),id,encoded]);
    return { id, email };
  }

  async function mailbox(host: Host) {
    const path = join(root, 'mailbox', orgIds.get(host)!);
    const files = await readdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    });
    return { path, files };
  }

  async function requestRecovery(host: Host, email: string, remoteAddress?: string) {
    const before = await mailbox(host);
    const response = await app.inject({ method: 'POST', url: '/api/auth/forgot-password', headers: headers(host), payload: { email }, remoteAddress });
    expect(response.statusCode).toBe(202);
    expect(response.body.includes('token=')).toBe(false);
    const after = await mailbox(host);
    const added = after.files.filter(file => !before.files.includes(file));
    expect(added.length).toBe(1);
    const file = join(after.path, added[0]);
    const mail = JSON.parse(await readFile(file, 'utf8')) as Mail;
    expect(mail.orgId).toBe(orgIds.get(host));
    expect(mail.hostname).toBe(host);
    const token = new URL(mail.link).hash.slice(1);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    return { token, file, mail };
  }

  function reset(host: Host, token: string) {
    return app.inject({ method: 'POST', url: '/api/auth/reset-password',
      headers: headers(host), payload: { token, password: testPassword } });
  }

  function cookie(header: string | string[] | number | undefined) {
    const value = Array.isArray(header) ? header[0] : header;
    expect(typeof value).toBe('string');
    return String(value).split(';')[0];
  }

  async function login(host: Host, email: string, previous?: string) {
    const response = await app.inject({ method: 'POST', url: '/api/auth/login',
      headers: { ...headers(host), ...(previous ? {cookie:previous} : {}) }, payload: {email,password:testPassword} });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().destination).toBe(host === 'backoffice.localhost' ? '/backoffice' : '/app');
    return { cookie: cookie(response.headers['set-cookie']), response };
  }

  function session(host: Host, sessionCookie?: string) {
    return app.inject({ method: 'GET', url: '/api/auth/session', headers: { host, ...(sessionCookie ? { cookie: sessionCookie } : {}) } });
  }

  it.each(hosts)('resolve apenas a organização vinculada a %s', async host => {
    const response = await app.inject({ method: 'GET', url: '/api/context', headers: { host } });
    expect(response.statusCode).toBe(200);
    expect(response.json().org.id).toBe(orgIds.get(host));
  });

  it('rejeita host sem organização e sessão anônima', async () => {
    const unknown = await app.inject({ method: 'GET', url: '/api/context', headers: { host: 'desconhecido.localhost' } });
    expect(unknown.statusCode).toBe(404);
    expect((await session('localhost')).statusCode).toBe(401);
  });

  it('cadastro público concede somente student na organização Matraca', async () => {
    const email = `${randomUUID()}@example.test`;
    const response = await app.inject({ method: 'POST', url: '/api/auth/register/client', headers: headers('localhost'),
      payload: { name: 'Aluno novo', email, password: testPassword, ...registrationConfirmations } });
    expect(response.statusCode).toBe(202);
    expect(response.body.includes('token=')).toBe(false);
    expect((await db.query('SELECT id FROM users WHERE email=$1', [email])).rowCount).toBe(0);
    const mail = JSON.parse(await readFile(join((await mailbox('localhost')).path, `${response.json().challengeId}.json`), 'utf8')) as Mail;
    const verified = await app.inject({method:'POST',url:'/api/auth/verify-email',
      headers:{...headers('localhost'),cookie:cookie(response.headers['set-cookie'])},
      payload:{challengeId:mail.challengeId,code:mail.code}});
    expect(verified.statusCode).toBe(204);
    const result = await db.query('SELECT org_id,roles FROM users WHERE email=$1', [email]);
    expect(result.rows).toEqual([{ org_id: orgIds.get('localhost'), roles: ['student'] }]);
  });

  it('não aceita cadastro público em parceiro nem elevação de papel por payload', async () => {
    const email = `${randomUUID()}@example.test`;
    const partner = await app.inject({ method: 'POST', url: '/api/auth/register/client', headers: headers('parceiro.localhost'),
      payload: { name: 'Intruso', email, password: testPassword, ...registrationConfirmations } });
    expect(partner.statusCode).toBe(403);
    const elevation = await app.inject({ method: 'POST', url: '/api/auth/register/client', headers: headers('localhost'),
      payload: { name: 'Intruso', email, password: testPassword, ...registrationConfirmations,
        roles: ['operator', 'org_admin'], orgId: orgIds.get('parceiro.localhost') } });
    expect(elevation.statusCode).toBe(400);
    expect((await db.query('SELECT id FROM users WHERE email=$1', [email])).rowCount).toBe(0);
  });

  it('pedido de recuperação não revela existência nem suspensão da conta', async () => {
    const active = await user('localhost');
    const suspended = await user('localhost', { status: 'suspended' });
    const bodies: string[] = [];
    for (const email of [active.email, suspended.email, `${randomUUID()}@example.test`]) {
      const response = await app.inject({ method: 'POST', url: '/api/auth/forgot-password', headers: headers('localhost'), payload: { email } });
      expect(response.statusCode).toBe(202);
      expect(response.body.includes('token=')).toBe(false);
      bodies.push(response.body);
    }
    expect(new Set(bodies).size).toBe(1);
  });

  it('novo cadastro não reativa uma conta suspensa existente', async () => {
    const account = await user('localhost', { status: 'suspended' });
    const before = await mailbox('localhost');
    const response = await app.inject({ method: 'POST', url: '/api/auth/register/client', headers: headers('localhost'),
      payload: { name: 'Outro nome', email: account.email, password: testPassword, ...registrationConfirmations } });
    expect(response.statusCode).toBe(202);
    expect((await db.query('SELECT status,name FROM users WHERE id=$1', [account.id])).rows[0]).toEqual({ status: 'suspended', name: 'Pessoa de teste' });
    expect((await mailbox('localhost')).files.length).toBe(before.files.length);
  });

  it('login de convidado com senha ativa o usuário e preserva os papéis atribuídos', async () => {
    const account = await user('parceiro.localhost', { status: 'invited', roles: ['teacher'] });
    const signedIn = await login('parceiro.localhost', account.email);
    expect((await db.query('SELECT status FROM users WHERE id=$1', [account.id])).rows[0].status).toBe('active');
    expect((await session('parceiro.localhost', signedIn.cookie)).json().user.roles).toEqual(['teacher']);
  });

  it('mesmo e-mail em três organizações tem contas e sessões independentes', async () => {
    const email = `${randomUUID()}@example.test`;
    const orgHosts: Host[] = ['localhost', 'parceiro.localhost', 'empresa.localhost'];
    for (const host of orgHosts) {
      const account = await user(host, { email });
      const signedIn = await login(host, email);
      const own = await session(host, signedIn.cookie);
      expect(own.statusCode).toBe(200);
      expect(own.json().user.id).toBe(account.id);
      expect(own.json().org.id).toBe(orgIds.get(host));
      for (const other of hosts.filter(value => value !== host)) {
        expect((await session(other, signedIn.cookie)).statusCode).toBe(401);
      }
    }
  });

  it('operador autentica separadamente no backoffice', async () => {
    const operator = await user('backoffice.localhost', { roles: ['operator'] });
    const signedIn = await login('backoffice.localhost', operator.email);
    expect((await session('backoffice.localhost', signedIn.cookie)).json().user.roles).toEqual(['operator']);
    expect((await session('localhost', signedIn.cookie)).statusCode).toBe(401);
  });

  it.each([
    { host: 'backoffice.localhost' as Host, roles: ['student'] },
    { host: 'parceiro.localhost' as Host, roles: ['operator'] },
  ])('papéis incompatíveis com $host não recebem recuperação', async ({ host, roles }) => {
    const account = await user(host, { roles });
    const before = await mailbox(host);
    const response = await app.inject({ method: 'POST', url: '/api/auth/forgot-password', headers: headers(host), payload: { email: account.email } });
    expect(response.statusCode).toBe(202);
    expect((await mailbox(host)).files.length).toBe(before.files.length);
  });

  it('token de recuperação em outro host falha sem consumir o desafio correto', async () => {
    const account = await user('localhost');
    const mail = await requestRecovery('localhost', account.email);
    expect((await reset('parceiro.localhost', mail.token)).statusCode).toBe(400);
    expect((await reset('localhost', mail.token)).statusCode).toBe(204);
    expect((await session('localhost')).statusCode).toBe(401);
  });

  it('pré-carregar recuperação não consome nem altera a sessão; entrada posterior revoga o cookie anterior', async () => {
    const former = await user('localhost'), next = await user('localhost');
    const signed = await login('localhost', former.email);
    const issued = await requestRecovery('localhost', next.email);
    for (const method of ['GET', 'HEAD'] as const) {
      const opened = await app.inject({ method, url: '/reset-password', headers: { host: 'localhost', cookie: signed.cookie } });
      expect(opened.headers['set-cookie']).toBeUndefined();
    }
    expect((await session('localhost', signed.cookie)).json().user.id).toBe(former.id);
    expect((await db.query('SELECT consumed_at FROM identity_challenges WHERE id=$1',[issued.mail.challengeId])).rows[0].consumed_at).toBeNull();
    const resetResponse = await reset('localhost', issued.token);
    expect(resetResponse.statusCode).toBe(204);
    expect(String(resetResponse.headers['set-cookie'])).not.toContain('Max-Age=604800');
    expect((await session('localhost', signed.cookie)).json().user.id).toBe(former.id);
    const confirmed = await login('localhost', next.email, signed.cookie);
    expect((await session('localhost', signed.cookie)).statusCode).toBe(401);
    expect((await session('localhost', confirmed.cookie)).json().user.id).toBe(next.id);
  });

  it('token de recuperação consumido não pode ser usado novamente', async () => {
    const account = await user('localhost');
    const issued = await requestRecovery('localhost', account.email);
    expect((await reset('localhost', issued.token)).statusCode).toBe(204);
    const replay = await reset('localhost', issued.token);
    expect(replay.statusCode).toBe(400);
    expect(replay.headers['set-cookie']).toBeUndefined();
  });

  it('duas redefinições simultâneas consomem o token uma única vez sem criar sessão', async () => {
    const account = await user('localhost');
    const mail = await requestRecovery('localhost', account.email);
    const responses = await Promise.all([reset('localhost', mail.token), reset('localhost', mail.token)]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([204,400]);
    expect((await db.query('SELECT id FROM sessions WHERE user_id=$1', [account.id])).rowCount).toBe(0);
  });

  it('token expirado não muda a credencial nem cria sessão', async () => {
    const account = await user('localhost');
    const mail = await requestRecovery('localhost', account.email);
    await db.query("UPDATE identity_challenges SET created_at=now()-interval '30 minutes', expires_at=now()-interval '1 minute' WHERE user_id=$1", [account.id]);
    expect((await reset('localhost', mail.token)).statusCode).toBe(400);
    expect((await db.query('SELECT revision FROM password_credentials WHERE user_id=$1', [account.id])).rows[0].revision).toBe(1);
    expect((await db.query('SELECT id FROM sessions WHERE user_id=$1', [account.id])).rowCount).toBe(0);
  });

  it('suspensão posterior à emissão da recuperação impede redefinição e login', async () => {
    const account = await user('localhost');
    const mail = await requestRecovery('localhost', account.email);
    await db.query("UPDATE users SET status='suspended' WHERE id=$1", [account.id]);
    expect((await reset('localhost', mail.token)).statusCode).toBe(400);
    expect((await app.inject({method:'POST',url:'/api/auth/login',headers:headers('localhost'),payload:{email:account.email,password:testPassword}})).statusCode).toBe(401);
    expect((await db.query('SELECT id FROM sessions WHERE user_id=$1', [account.id])).rowCount).toBe(0);
  });

  it('cookie é restrito ao host, HTTP-only e protegido contra uso entre sites', async () => {
    const account = await user('localhost');
    const signedIn = await login('localhost', account.email);
    const raw = String(signedIn.response.headers['set-cookie']);
    expect(/httponly/i.test(raw)).toBe(true);
    expect(/samesite=(lax|strict)/i.test(raw)).toBe(true);
    expect(/(?:^|;)\s*domain=/i.test(raw)).toBe(false);
    expect(/path=\//i.test(raw)).toBe(true);
  });

  it('suspender usuário revoga imediatamente o acesso da sessão existente', async () => {
    const account = await user('parceiro.localhost');
    const signedIn = await login('parceiro.localhost', account.email);
    await db.query("UPDATE users SET status='suspended' WHERE id=$1", [account.id]);
    expect((await session('parceiro.localhost', signedIn.cookie)).statusCode).toBe(401);
    await db.query("UPDATE users SET status='active' WHERE id=$1", [account.id]);
    expect((await session('parceiro.localhost', signedIn.cookie)).statusCode).toBe(401);
    expect((await login('parceiro.localhost', account.email)).cookie).toMatch(/^matraca_session=/u);
  });

  it('suspender organização bloqueia as sessões existentes', async () => {
    const account = await user('empresa.localhost');
    const signedIn = await login('empresa.localhost', account.email);
    await db.query("UPDATE orgs SET status='suspended' WHERE id=$1", [orgIds.get('empresa.localhost')]);
    try {
      expect((await session('empresa.localhost', signedIn.cookie)).statusCode).toBe(401);
    } finally {
      await db.query("UPDATE orgs SET status='active' WHERE id=$1", [orgIds.get('empresa.localhost')]);
    }
    expect((await session('empresa.localhost', signedIn.cookie)).statusCode).toBe(401);
  });

  it('papéis atuais são lidos do banco a cada consulta da sessão', async () => {
    const account = await user('parceiro.localhost', { roles: ['org_admin'] });
    const signedIn = await login('parceiro.localhost', account.email);
    await db.query('UPDATE users SET roles=$1 WHERE id=$2', [['student'], account.id]);
    const current = await session('parceiro.localhost', signedIn.cookie);
    expect(current.statusCode).toBe(200);
    expect(current.json().user.roles).toEqual(['student']);
  });

  it('sessão expirada e logout impedem reutilização do cookie', async () => {
    const account = await user('localhost');
    const expired = await login('localhost', account.email);
    await db.query("UPDATE sessions SET created_at=now()-interval '2 hours', expires_at=now()-interval '1 minute' WHERE user_id=$1", [account.id]);
    expect((await session('localhost', expired.cookie)).statusCode).toBe(401);
    const fresh = await login('localhost', account.email);
    const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { ...headers('localhost'), cookie: fresh.cookie } });
    expect(logout.statusCode).toBeLessThan(300);
    expect(logout.headers['set-cookie']).toBeDefined();
    expect((await session('localhost', fresh.cookie)).statusCode).toBe(401);
  });

  it('sessão persiste após recriar a aplicação com o mesmo banco', async () => {
    const account = await user('localhost');
    const signedIn = await login('localhost', account.email);
    const restarted = await createApp({ databaseUrl, storageRoot: join(root, 'objects') });
    try {
      const response = await restarted.inject({ method: 'GET', url: '/api/auth/session', headers: { host: 'localhost', cookie: signedIn.cookie } });
      expect(response.statusCode).toBe(200);
      expect(response.json().user.id).toBe(account.id);
    } finally { await restarted.close(); }
  });

  it('mutações exigem header explícito e rejeitam origem externa ou malformada', async () => {
    const email = `${randomUUID()}@example.test`;
    const attempts = [
      { host: 'localhost' },
      { ...headers('localhost'), origin: 'https://evil.example' },
      { ...headers('localhost'), origin: 'not-an-origin' },
      { ...headers('localhost'), origin: 'http://parceiro.localhost' },
    ];
    for (const attempt of attempts) {
      const response = await app.inject({ method: 'POST', url: '/api/auth/forgot-password', headers: attempt, payload: { email } });
      expect(response.statusCode).toBe(403);
    }
  });

  it('token fica somente na caixa privada; banco guarda hash e arquivos têm permissões restritas', async () => {
    const account = await user('localhost');
    const mail = await requestRecovery('localhost', account.email);
    const stored = await db.query('SELECT secret_hash FROM identity_challenges WHERE user_id=$1', [account.id]);
    expect(stored.rows[0].secret_hash === mail.token).toBe(false);
    expect(stored.rows[0].secret_hash === createHash('sha256').update(mail.token).digest('hex')).toBe(true);
    expect((await stat(mail.file)).mode & 0o777).toBe(0o600);
    expect((await stat((await mailbox('localhost')).path)).mode & 0o777).toBe(0o700);
    const exposed = await app.inject({ method: 'GET', url: '/api/mailbox', headers: { host: 'localhost' } });
    expect(exposed.statusCode).toBe(404);
  });

  it('a cota de uma origem preserva o login de outra e volta a valer após a janela', async () => {
    const first = await user('localhost'), second = await user('localhost');
    const source = '127.0.0.44';
    const digest = createHash('sha256').update(`password:host-origin:localhost:${source}`).digest('hex');
    await db.query('INSERT INTO auth_rate_limits(key_hash,attempts) VALUES($1,48)', [digest]);
    const prior = (await mailbox('localhost')).files;
    const throttled = await app.inject({ method: 'POST', url: '/api/auth/forgot-password',
      headers: { ...headers('localhost'), 'x-forwarded-for': '127.0.0.45' }, payload: { email: first.email }, remoteAddress: source });
    expect(throttled.statusCode).toBe(202);
    expect((await mailbox('localhost')).files).toEqual(prior);
    await requestRecovery('localhost', second.email, '127.0.0.45');
    await db.query("UPDATE auth_rate_limits SET window_started_at=clock_timestamp()-interval '16 minutes' WHERE key_hash=$1", [digest]);
    await requestRecovery('localhost', first.email, source);
    expect((await db.query('SELECT attempts FROM auth_rate_limits WHERE key_hash=$1', [digest])).rows[0].attempts).toBe(1);
  });

  it('reconhece a origem assinada pelo proxy local e ignora cabeçalhos sem prova', async () => {
    const account = await user('localhost');
    const address = '127.0.0.46';
    const secret = randomBytes(32).toString('base64url');
    const saturated = createHash('sha256').update('password:host-origin:localhost:127.0.0.1').digest('hex');
    const before = (await mailbox('localhost')).files;
    vi.stubEnv('MATRACA_DEV_PROXY_SECRET', secret);
    await db.query('INSERT INTO auth_rate_limits(key_hash,attempts) VALUES($1,48) ON CONFLICT(key_hash) DO UPDATE SET attempts=48', [saturated]);
    try {
      const request = (proof: string) => app.inject({ method: 'POST', url: '/api/auth/forgot-password', remoteAddress: '127.0.0.1',
        headers: { ...headers('localhost'), [clientAddressHeader]: address, [clientProofHeader]: proof }, payload: { email: account.email } });
      const untrusted = await request('0'.repeat(64));
      expect(untrusted.statusCode).toBe(202);
      expect((await mailbox('localhost')).files).toEqual(before);
      const trusted = await request(signDevAddress(secret, address, 'localhost'));
      expect(trusted.statusCode).toBe(202);
      expect((await mailbox('localhost')).files.length).toBe(before.length + 1);
    } finally {
      vi.unstubAllEnvs();
      await db.query('DELETE FROM auth_rate_limits WHERE key_hash=$1', [saturated]);
    }
  });

  it('repetir pedidos além do limite não produz mais recuperações nem revela o bloqueio', async () => {
    const account = await user('localhost');
    const before = await mailbox('localhost');
    const bodies = new Set<string>();
    for (let attempt = 0; attempt < 6; attempt++) {
      const response = await app.inject({ method: 'POST', url: '/api/auth/forgot-password', headers: headers('localhost'), payload: { email: account.email } });
      expect(response.statusCode).toBe(202);
      bodies.add(response.body);
    }
    const after = await mailbox('localhost');
    expect(after.files.filter(file => !before.files.includes(file)).length).toBe(5);
    expect(bodies.size).toBe(1);
  });
});
