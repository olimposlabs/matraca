import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { createDatabase, type Database } from '../server/db.js';
import { testDatabaseUrl } from '../server/local-database-config.js';
import { assertMarketplaceServiceAvailable } from '../server/marketplace-access.js';
import { getWallet, grantInitialCredit } from '../server/wallet.js';

type Tenant = { orgId: string; host: string };
type Actor = Tenant & { userId: string; cookie: string };
const services = ['private_lesson', 'human_review', 'development_mentoring'] as const;
const migrations = new URL('../server/migrations/', import.meta.url);
const foundationMigration = '020_marketplace_foundation.sql';
const endpoint = '/api/marketplace/capabilities';
const closedCapabilities = {
  publishOffers: false, submitProposals: false, contractServices: false, accessClientMaterials: false,
};
const servicesAfterReview = { private_lesson: false, human_review: true, development_mentoring: false };

async function migrate(db: Database, before?: string) {
  for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql') && (!before || name < before)).sort()) {
    await db.query(await readFile(new URL(file, migrations), 'utf8'));
  }
}

async function tenant(db: Database, kind = 'matraca'): Promise<Tenant> {
  const orgId = randomUUID(), slug = `market-${randomUUID()}`, host = `${slug}.localhost`;
  await db.query("INSERT INTO orgs(id,slug,name,kind) VALUES($1,$2,'Marketplace sintético',$3)", [orgId, slug, kind]);
  await db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)', [host, orgId]);
  return { orgId, host };
}

async function session(db: Database, account: Tenant & { userId: string }): Promise<Actor> {
  const token = randomBytes(32).toString('base64url');
  await db.query(`INSERT INTO sessions(org_id,user_id,hostname,token_hash,expires_at)
    VALUES($1,$2,$3,$4,clock_timestamp()+interval '1 hour')`,
  [account.orgId, account.userId, account.host, createHash('sha256').update(token).digest('hex')]);
  return { ...account, cookie: `matraca_session=${token}` };
}

async function person(db: Database, org: Tenant, roles: string[] = ['student']): Promise<Actor> {
  const userId = randomUUID();
  await db.query(`INSERT INTO users(id,org_id,email,name,roles,status)
    VALUES($1,$2,$3,'Pessoa sintética',$4,'active')`, [userId, org.orgId, `${userId}@example.test`, roles]);
  return session(db, { ...org, userId });
}

async function application(db: Database, actor: Actor, status = 'draft', revision = 1) {
  return db.query('INSERT INTO mentor_applications(org_id,user_id,status,revision) VALUES($1,$2,$3,$4)',
    [actor.orgId, actor.userId, status, revision]);
}

describe('AV01: fronteiras de acesso ao marketplace avulso', () => {
  const schema = `marketplace_test_${randomUUID().replaceAll('-', '')}`;
  let control: Database, db: Database, app: FastifyInstance, root: string;

  beforeAll(async () => {
    const base = testDatabaseUrl();
    control = createDatabase(base);
    await control.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(base);
    isolated.searchParams.set('options', `-c search_path=${schema}`);
    db = createDatabase(isolated.href);
    await migrate(db);
    root = await mkdtemp(join(tmpdir(), 'matraca-marketplace-'));
    app = await createApp({ databaseUrl: isolated.href, storageRoot: join(root, 'objects') });
    // Exercise the exported server guard through HTTP without adding a production sales endpoint.
    for (const service of services) app.post(`/api/test-marketplace/${service}`, async () => {
      assertMarketplaceServiceAvailable(service);
      return { activated: true };
    });
  });

  afterAll(async () => {
    await app?.close();
    await db?.close();
    if (control) {
      try { await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
      finally { await control.close(); }
    }
    if (root) await rm(root, { recursive: true, force: true });
  });

  function call(actor: Actor, url = endpoint, method: 'GET' | 'POST' = 'GET') {
    return app.inject({ method, url,
      headers: { host: actor.host, origin: `http://${actor.host}`, cookie: actor.cookie, 'x-matraca-request': '1' } });
  }

  it('cliente recebe somente capacidades próprias, sem candidatura nem informação pessoal', async () => {
    const actor = await person(db, await tenant(db));
    const response = await call(actor);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      capabilities: { client: true, mentor: false, mentorApproved: false, ...closedCapabilities, contractServices: true },
      mentorApplication: null, services: servicesAfterReview,
    });
    expect((await db.query('SELECT user_id FROM mentor_applications WHERE org_id=$1', [actor.orgId])).rowCount).toBe(0);
    expect((await db.query('SELECT user_id FROM wallets WHERE org_id=$1', [actor.orgId])).rowCount).toBe(0);
  });

  it('mentor é distinto de professor escolar e não recebe acesso ao histórico de aluno', async () => {
    const org = await tenant(db), mentor = await person(db, org, ['mentor']), student = await person(db, org);
    await application(db, mentor, 'approved');
    const teacher = await person(db, org, ['teacher']);
    await db.query("INSERT INTO teacher_profiles(org_id,user_id,approval_status) VALUES($1,$2,'approved')", [org.orgId, teacher.userId]);
    const teacherResponse = await call(teacher);
    expect(teacherResponse.statusCode).toBe(200);
    expect(teacherResponse.json()).toEqual({
      capabilities: { client: false, mentor: false, mentorApproved: false, ...closedCapabilities },
      mentorApplication: null, services: servicesAfterReview,
    });
    expect((await call(mentor, `/api/mentoring/students/${student.userId}`)).statusCode).toBe(403);
    expect((await call(mentor, `/api/journey/evolution?studentId=${student.userId}`)).statusCode).toBe(403);
    expect((await db.query('SELECT user_id FROM teacher_profiles WHERE user_id=$1', [mentor.userId])).rowCount).toBe(0);
    expect((await db.query('SELECT user_id FROM wallets WHERE user_id=$1', [mentor.userId])).rowCount).toBe(0);
  });

  it.each(['draft', 'pending', 'rejected', 'suspended'])('candidatura %s não libera publicação, propostas, venda ou materiais', async status => {
    const actor = await person(db, await tenant(db), ['mentor']);
    await application(db, actor, status, 2);
    const response = await call(actor);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      capabilities: { client: false, mentor: true, mentorApproved: false, ...closedCapabilities },
      mentorApplication: { status, revision: 2 }, services: servicesAfterReview,
    });
  });

  it('aprovação identifica o mentor sem antecipar capacidades de fases ainda não implementadas', async () => {
    const actor = await person(db, await tenant(db), ['mentor']);
    await application(db, actor, 'approved', 3);
    const response = await call(actor);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      capabilities: { client: false, mentor: true, mentorApproved: true, ...closedCapabilities },
      mentorApplication: { status: 'approved', revision: 3 }, services: servicesAfterReview,
    });
  });

  it.each(services)('servidor aplica o gate de %s mesmo para conta dupla aprovada', async service => {
    const actor = await person(db, await tenant(db), ['student', 'mentor']);
    await application(db, actor, 'approved');
    const response = await call(actor, `/api/test-marketplace/${service}`, 'POST');
    expect(response.statusCode, response.body).toBe(servicesAfterReview[service] ? 200 : 403);
    expect(response.json()).toHaveProperty(servicesAfterReview[service] ? 'activated' : 'error');
  });

  it.each([{ kind: 'partner', roles: ['student', 'teacher'] }, { kind: 'backoffice', roles: ['operator'] }])(
    'nega marketplace no tenant $kind mesmo com identidade válida', async ({ kind, roles }) => {
      const actor = await person(db, await tenant(db, kind), roles);
      expect((await call(actor, '/api/auth/session')).statusCode).toBe(200);
      expect((await call(actor)).statusCode).toBe(403);
    },
  );

  it('não usa sessão de outro host nem aceita consulta anônima', async () => {
    const actor = await person(db, await tenant(db), ['mentor']);
    const other = await tenant(db);
    expect((await app.inject({ method: 'GET', url: endpoint, headers: { host: actor.host } })).statusCode).toBe(401);
    expect((await call({ ...actor, host: other.host })).statusCode).toBe(401);
  });

  it('conta dupla preserva uma identidade, uma carteira e o lançamento inicial após leituras concorrentes', async () => {
    const actor = await person(db, await tenant(db));
    const initial = await grantInitialCredit(db, actor);
    await db.query("UPDATE users SET roles=ARRAY['student','mentor'] WHERE id=$1", [actor.userId]);
    await application(db, actor, 'approved');
    const responses = await Promise.all([call(actor), call(actor), call(actor)]);
    for (const response of responses) {
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().capabilities).toEqual({ client: true, mentor: true, mentorApproved: true, ...closedCapabilities, contractServices: true });
    }
    expect((await db.query('SELECT id FROM users WHERE org_id=$1', [actor.orgId])).rows).toEqual([{ id: actor.userId }]);
    expect((await db.query('SELECT org_id,user_id FROM wallets WHERE org_id=$1', [actor.orgId])).rows)
      .toEqual([{ org_id: actor.orgId, user_id: actor.userId }]);
    expect((await db.query('SELECT id,delta,source FROM wallet_entries WHERE org_id=$1', [actor.orgId])).rows)
      .toEqual([{ id: initial.id, delta: 1, source: 'initial' }]);
    expect(await getWallet(db, actor)).toEqual({ balance: 1, reserved: 0, available: 1 });
  });

  it('revogar papel de mentor preserva candidatura histórica sem conservar sua capacidade', async () => {
    const actor = await person(db, await tenant(db), ['student', 'mentor']);
    await application(db, actor, 'approved');
    await db.query("UPDATE users SET roles=ARRAY['student'] WHERE id=$1", [actor.userId]);
    const response = await call(actor);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      capabilities: { client: true, mentor: false, mentorApproved: false, ...closedCapabilities, contractServices: true },
      mentorApplication: null, services: servicesAfterReview,
    });
    expect((await db.query('SELECT status FROM mentor_applications WHERE user_id=$1', [actor.userId])).rows)
      .toEqual([{ status: 'approved' }]);
  });

  it.each(['session', 'expired', 'user', 'organization', 'archived', 'user_privacy', 'org_privacy'] as const)(
    'nega capacidades após revogação ou indisponibilidade: %s', async reason => {
      const actor = await person(db, await tenant(db), ['mentor']);
      await application(db, actor, 'approved');
      expect((await call(actor)).statusCode).toBe(200);
      if (reason === 'session') await db.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1', [actor.userId]);
      else if (reason === 'expired') await db.query("UPDATE sessions SET created_at=clock_timestamp()-interval '2 hours',expires_at=clock_timestamp()-interval '1 hour' WHERE user_id=$1", [actor.userId]);
      else if (reason === 'user') await db.query("UPDATE users SET status='suspended' WHERE id=$1", [actor.userId]);
      else if (reason === 'organization') await db.query("UPDATE orgs SET status='suspended' WHERE id=$1", [actor.orgId]);
      else if (reason === 'archived') await db.query('UPDATE users SET archived_at=clock_timestamp() WHERE id=$1', [actor.userId]);
      else if (reason === 'user_privacy') await db.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1', [actor.userId]);
      else await db.query('UPDATE orgs SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1', [actor.orgId]);
      expect((await call(actor)).statusCode).toBe(401);
    },
  );

  it('settings, profile e query adulterados não habilitam serviços nem aprovação', async () => {
    const actor = await person(db, await tenant(db), ['student', 'mentor']);
    await application(db, actor, 'pending');
    const forged = { marketplaceEnabled: true, mentorApproved: true, publishOffers: true,
      submitProposals: true, contractServices: true, accessClientMaterials: true,
      services: { private_lesson: true, human_review: true, development_mentoring: true } };
    await db.query('UPDATE orgs SET settings=$2 WHERE id=$1', [actor.orgId, forged]);
    await db.query('UPDATE users SET profile=$2 WHERE id=$1', [actor.userId, forged]);
    const response = await call(actor, `${endpoint}?mentorApproved=true&contractServices=true`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      capabilities: { client: true, mentor: true, mentorApproved: false, ...closedCapabilities, contractServices: true },
      mentorApplication: { status: 'pending', revision: 1 }, services: servicesAfterReview,
    });
    for (const service of services) {
      expect((await call(actor, `/api/test-marketplace/${service}`, 'POST')).statusCode).toBe(servicesAfterReview[service] ? 200 : 403);
    }
  });

  it.each(['mentor_role', 'client_role', 'session', 'user', 'organization', 'application'] as const)(
    'revalida %s alterado enquanto a consulta aguardava lock', async reason => {
      const actor = await person(db, await tenant(db), ['student', 'mentor']);
      await application(db, actor, 'approved');
      const blocker = await db.pool.connect();
      let pending: Promise<Awaited<ReturnType<typeof call>>> | undefined;
      try {
        await blocker.query('BEGIN');
        if (reason === 'organization') await blocker.query('SELECT id FROM orgs WHERE id=$1 FOR UPDATE', [actor.orgId]);
        else if (reason === 'application') await blocker.query('SELECT user_id FROM mentor_applications WHERE user_id=$1 FOR UPDATE', [actor.userId]);
        else await blocker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [actor.userId]);
        const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        pending = call(actor).then(response => response);
        await expect.poll(async () => (await control.query<{ blocked: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked', [pid],
        )).rows[0].blocked, { timeout: 3000, interval: 10 }).toBe(true);
        if (reason === 'mentor_role') await blocker.query("UPDATE users SET roles=ARRAY['student'] WHERE id=$1", [actor.userId]);
        else if (reason === 'client_role') await blocker.query("UPDATE users SET roles=ARRAY['mentor'] WHERE id=$1", [actor.userId]);
        else if (reason === 'session') await blocker.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1', [actor.userId]);
        else if (reason === 'user') await blocker.query("UPDATE users SET status='suspended' WHERE id=$1", [actor.userId]);
        else if (reason === 'organization') await blocker.query("UPDATE orgs SET status='suspended' WHERE id=$1", [actor.orgId]);
        else await blocker.query("UPDATE mentor_applications SET status='suspended',revision=revision+1 WHERE user_id=$1", [actor.userId]);
        await blocker.query('COMMIT');
        const response = await pending;
        if (reason === 'session' || reason === 'user' || reason === 'organization') expect(response.statusCode).toBe(401);
        else {
          expect(response.statusCode, response.body).toBe(200);
          expect(response.json().capabilities).toEqual({
            client: reason !== 'client_role', mentor: reason !== 'mentor_role',
            mentorApproved: reason === 'client_role', ...closedCapabilities, contractServices: reason !== 'client_role',
          });
          if (reason === 'application') expect(response.json().mentorApplication).toEqual({ status: 'suspended', revision: 2 });
          if (reason === 'mentor_role') expect(response.json().mentorApplication).toBeNull();
        }
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
        await pending?.catch(() => {});
      }
    },
  );

  it.each(['partner', 'backoffice'])('banco impede promover identidade %s a mentor', async kind => {
    const actor = await person(db, await tenant(db, kind), kind === 'backoffice' ? ['operator'] : ['student']);
    await expect(db.query("UPDATE users SET roles=roles||ARRAY['mentor'] WHERE id=$1", [actor.userId]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(person(db, actor, ['mentor'])).rejects.toMatchObject({ code: '23514' });
  });

  it('banco impede mover organização com mentor para outro realm', async () => {
    const actor = await person(db, await tenant(db), ['mentor']);
    await expect(db.query("UPDATE orgs SET kind='partner' WHERE id=$1", [actor.orgId]))
      .rejects.toMatchObject({ code: '23514' });
    expect((await call(actor)).statusCode).toBe(200);
  });

  it('candidatura exige mentor do mesmo tenant, estado conhecido, revisão positiva e identidade única', async () => {
    const org = await tenant(db), mentor = await person(db, org, ['mentor']), student = await person(db, org);
    const foreign = await tenant(db);
    await expect(application(db, student)).rejects.toMatchObject({ code: '23514' });
    await expect(application(db, { ...mentor, orgId: foreign.orgId })).rejects.toMatchObject({ code: '23514' });
    await expect(application(db, mentor, 'unknown')).rejects.toMatchObject({ code: '23514' });
    await expect(application(db, mentor, 'draft', 0)).rejects.toMatchObject({ code: '23514' });
    await application(db, mentor);
    await expect(application(db, mentor)).rejects.toMatchObject({ code: '23505' });
    expect((await db.query('SELECT org_id,user_id,status,revision FROM mentor_applications WHERE user_id=$1', [mentor.userId])).rows)
      .toEqual([{ org_id: org.orgId, user_id: mentor.userId, status: 'draft', revision: 1 }]);
  });
});

it('upgrade 019→020 preserva IDs, sessões, papéis escolares, mídia e crédito inicial existentes', async () => {
  const schema = `marketplace_upgrade_${randomUUID().replaceAll('-', '')}`;
  const base = testDatabaseUrl(), control = createDatabase(base), isolated = new URL(base);
  isolated.searchParams.set('options', `-c search_path=${schema}`);
  const db = createDatabase(isolated.href);
  try {
    await control.query(`CREATE SCHEMA ${schema}`);
    await migrate(db, foundationMigration);
    const org = await tenant(db), student = await person(db, org), teacher = await person(db, org, ['teacher']);
    const initial = await grantInitialCredit(db, student), recordingId = randomUUID();
    await db.query("INSERT INTO teacher_profiles(org_id,user_id,approval_status) VALUES($1,$2,'approved')", [org.orgId, teacher.userId]);
    await db.query(`INSERT INTO recordings(id,org_id,student_id,object_key,filename,mime_type,byte_length,duration_us,has_audio,has_video,
      container,probe,objective,purpose,scenario,maximum_seconds,source)
      VALUES($1,$2,$3,$4,'synthetic.wav','audio/wav',100,30000000,true,false,'wav','{}','Prática sintética','free','one_on_one',300,'upload')`,
    [recordingId, org.orgId, student.userId, `recordings/${recordingId}`]);
    const snapshot = async () => ({
      users: (await db.query('SELECT id,org_id,email,roles,status FROM users ORDER BY id')).rows,
      sessions: (await db.query('SELECT id,org_id,user_id,revoked_at FROM sessions ORDER BY id')).rows,
      teachers: (await db.query('SELECT org_id,user_id,approval_status FROM teacher_profiles')).rows,
      wallets: (await db.query('SELECT org_id,user_id,balance,reserved FROM wallets')).rows,
      entries: (await db.query('SELECT id,org_id,user_id,delta,source FROM wallet_entries')).rows,
      recordings: (await db.query('SELECT id,org_id,student_id,object_key FROM recordings')).rows,
    });
    const before = await snapshot();
    await expect(db.query("UPDATE users SET roles=ARRAY['student','mentor'] WHERE id=$1", [student.userId]))
      .rejects.toMatchObject({ code: '23514' });
    await db.query(await readFile(new URL(foundationMigration, migrations), 'utf8'));
    expect(await snapshot()).toEqual(before);
    expect((await db.query('SELECT user_id FROM mentor_applications')).rowCount).toBe(0);
    await db.query("UPDATE users SET roles=ARRAY['student','mentor'] WHERE id=$1", [student.userId]);
    await application(db, student);
    expect((await db.query('SELECT roles FROM users WHERE id=$1', [teacher.userId])).rows[0].roles).toEqual(['teacher']);
    expect((await db.query('SELECT id FROM wallet_entries WHERE user_id=$1', [student.userId])).rows).toEqual([{ id: initial.id }]);
    expect(await getWallet(db, student)).toEqual({ balance: 1, reserved: 0, available: 1 });
    expect((await db.query('SELECT id FROM recordings WHERE student_id=$1', [student.userId])).rows).toEqual([{ id: recordingId }]);
  } finally {
    await db.close();
    try { await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await control.close(); }
  }
});
