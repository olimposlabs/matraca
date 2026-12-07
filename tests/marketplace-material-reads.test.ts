import { randomBytes, randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMarketplaceMaterialFixture } from './marketplace-material-fixture.js';
import { passwordHeaders } from './password-identity-fixture.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { MATERIAL_READER_LIMITS, notifyMarketplaceMaterialReaders, openMarketplaceMaterialReader, type MarketplaceMaterialReader } from '../server/marketplace-material-leases.js';
import { materialByteRange } from '../server/marketplace-material-reads.js';
import { createDevMentorStream } from '../server/dev/mentor-stream.js';
import { createDatabase } from '../server/db.js';

const services = { human_review: true, private_lesson: false, development_mentoring: false };
describe('AV10: autorização contratual de bytes e relatório', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceMaterialFixture>>;
  beforeAll(async () => { f = await createMarketplaceMaterialFixture(); });
  afterAll(async () => { await f?.close(); });
  async function setup() {
    const item = await f.setup(), given = await f.grant(item.customer, item.base, { kind: 'recording', recordingId: item.media.id });
    const grantId: string = given.materials.grants[0].id;
    return { ...item, grantId, path: `${item.base}/${grantId}/media` };
  }
  const get = (actor: JourneyActor, path: string, headers: Record<string, string> = {}, method: 'GET' | 'HEAD' = 'GET') =>
    f.app.inject({ method, url: path, headers: { ...passwordHeaders(actor, actor.cookie), ...headers } });
  function request(actor: JourneyActor): FastifyRequest {
    return { server: f.app, headers: passwordHeaders(actor, actor.cookie),
      cookies: Object.fromEntries(actor.cookie.split(';').map(value => value.trim().split('='))) } as unknown as FastifyRequest;
  }
  async function waitFor(condition: () => boolean | Promise<boolean>, maximum = 2500) {
    const end = performance.now() + maximum;
    while (!await condition()) {
      if (performance.now() > end) throw new Error('Condição sintética não observada.');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  async function shortGrant(milliseconds: number) {
    const item = await f.setup(), grantId = randomUUID();
    await f.db.query('INSERT INTO marketplace_order_materials(org_id,order_id,client_id,mentor_id,revision) VALUES($1,$2,$3,$4,1)',
      [item.customer.orgId, item.order.id, item.customer.userId, item.mentor.userId]);
    await f.db.query(`INSERT INTO marketplace_material_grants(id,org_id,order_id,client_id,mentor_id,resource_type,recording_id,
      purpose,notice_version,granted_at,resource_expires_at,expires_at,materials_revision)
      VALUES($1,$2,$3,$4,$5,'recording',$6,'human_review','marketplace-human-material-v1',clock_timestamp(),
        clock_timestamp()+interval '30 days',clock_timestamp()+make_interval(secs=>$7::double precision/1000),1)`,
    [grantId, item.customer.orgId, item.order.id, item.customer.userId, item.mentor.userId, item.media.id, milliseconds]);
    return { ...item, grantId, path: `${item.base}/${grantId}/media` };
  }

  it('interrompe o streaming DEV após revogação gravada por outro processo', async () => {
    const { mentor, grantId, path } = await setup();
    const host = 'dev.matraca.ia.br';
    await f.db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)', [host, mentor.orgId]);
    await f.db.query('UPDATE sessions SET hostname=$1 WHERE user_id=$2', [host, mentor.userId]);
    const token = randomBytes(32).toString('base64url');
    let bytes = 0;
    let status = 0;
    let notify!: () => void;
    const started = new Promise<void>(resolve => { notify = resolve; });
    const output = new Writable({ write(chunk: Buffer, _encoding, callback) {
      bytes += chunk.byteLength;
      notify();
      callback();
    } });
    const handler = createDevMentorStream(token, async () => createDatabase(f.db.pool.options.connectionString!), async () => ({
      size: 15,
      stream: () => Readable.from((async function* () {
        for (let i = 0; i < 15; i++) {
          yield Buffer.from([i]);
          await delay(500);
        }
      })()),
      async close() {},
    }));
    const done = handler({
      path, httpMethod: 'GET',
      headers: { cookie: mentor.cookie, 'x-matraca-origin': token, 'x-matraca-viewer-host': host, 'x-matraca-viewer-ip': '192.0.2.10' },
    }, metadata => { status = metadata.statusCode; return output; });
    await Promise.race([started, done.then(() => { throw new Error(`A reprodução terminou antes de começar (${status}).`); })]);
    expect(status).toBe(200);
    await f.db.query(`UPDATE marketplace_material_grants SET revoked_at=clock_timestamp(),revocation_reason='client_revoked'
      WHERE id=$1`, [grantId]);
    const revoked = performance.now();
    await done;
    expect(performance.now() - revoked).toBeLessThan(MATERIAL_READER_LIMITS.leaseMs);
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(15);
  }, 15_000);

  it('mantém autorização em GET, HEAD, ranges e download sem expor dados privados', async () => {
    const item = await setup();
    const full = await get(item.mentor, item.path);
    expect(full.statusCode, full.body).toBe(200); expect(full.rawPayload.toString()).toBe('synthetic media');
    expect(full.headers['cache-control']).toBe('no-store'); expect(full.headers['x-content-type-options']).toBe('nosniff');
    expect(full.headers['content-disposition']).not.toContain('synthetic.wav');
    const range = await get(item.mentor, item.path, { range: 'bytes=0-3' });
    expect(range.statusCode).toBe(206); expect(range.rawPayload.toString()).toBe('synt'); expect(range.headers['content-range']).toBe('bytes 0-3/15');
    expect((await get(item.mentor, item.path, { range: 'bytes=-5' })).rawPayload.toString()).toBe('media');
    const head = await get(item.mentor, item.path, {}, 'HEAD'); expect(head.statusCode).toBe(200); expect(head.body).toBe(''); expect(head.headers['content-length']).toBe('15');
    expect((await get(item.mentor, item.path, { range: 'bytes=0-1,4-5' })).statusCode).toBe(416);
    const denied = await get(item.stranger, item.path, { range: 'bytes=999-' });
    expect(denied.statusCode).toBe(404); expect(denied.headers['content-range']).toBeUndefined(); expect(denied.rawPayload.toString()).not.toBe('synthetic media');
    expect((await get(item.operator, item.path)).statusCode).toBe(404);
    expect((await f.call(item.mentor, `/api/recordings/${item.media.id}/media`)).statusCode).toBe(403);
  });
  it('conhecer recurso ou grant não concede acesso de outro pedido ou organização', async () => {
    const first = await setup(), second = await setup();
    expect((await get(second.mentor, first.path)).statusCode).toBe(404);
    expect((await get(first.mentor, `${first.base}/${second.grantId}/media`)).statusCode).toBe(404);
    expect((await get(first.mentor, `${first.base}/${first.media.id}/media`)).statusCode).toBe(404);
    expect((await get(first.mentor, `${first.base}/${first.grantId}/report`)).statusCode).toBe(404);
  });
  it('revogação impede toda nova leitura e grava negativa sem rollback da auditoria', async () => {
    const item = await setup();
    const revoked = await f.call(item.customer, `${item.base}/${item.grantId}/revoke`, 'POST', { expectedMaterialsRevision: 1, clientKey: randomUUID() });
    expect(revoked.statusCode).toBe(200);
    for (const method of ['GET', 'HEAD'] as const) {
      const denied = await get(item.mentor, item.path, { range: 'bytes=999-' }, method);
      expect(denied.statusCode).toBe(403); expect(denied.headers['content-range']).toBeUndefined();
    }
    expect((await f.db.query(`SELECT outcome,reason FROM marketplace_material_access_events WHERE grant_id=$1 AND action='media'`, [item.grantId])).rows)
      .toContainEqual({ outcome: 'denied', reason: 'consent_revoked' });
  });
  it('TTL bruto vence antes do cron e bloqueio desfeito não reanima concessão', async () => {
    const old = await setup();
    await f.db.query("UPDATE recordings SET created_at=clock_timestamp()-interval '31 days' WHERE id=$1", [old.media.id]);
    expect((await get(old.mentor, old.path)).statusCode).toBe(403);
    expect(await f.storage.info(old.media.key)).toBeTruthy();
    const blocked = await setup();
    await f.db.query('INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active) VALUES($1,$2,$3,true)',
      [blocked.customer.orgId, blocked.customer.userId, blocked.mentor.userId]);
    await f.db.query('UPDATE marketplace_blocks SET active=false,revision=revision+1,updated_at=clock_timestamp() WHERE org_id=$1', [blocked.customer.orgId]);
    expect((await get(blocked.mentor, blocked.path)).statusCode).toBe(403);
  });
  it('report e export projetam apenas conteúdo consentido e dependem do grant principal', async () => {
    const item = await setup(), evaluationId = await f.evaluation(item.customer, item.media.id, true);
    const criteria = [{ id: 'clarity', title: 'Clareza', weight: 1, modality: 'audio', descriptors: ['Um', 'Dois', 'Três', 'Quatro'] }];
    const report = { provider: 'mock', simulated: true, overallLevel: 3, rubricVersion: 'synthetic-v1', summary: 'Síntese pedagógica.',
      strengths: ['Fala clara.'], practicePlan: ['Praticar uma abertura.'], observations: [{ criterionId: 'clarity', level: 3, rationale: 'Boa organização.',
        evidence: [{ startUs: 0, endUs: 500000, label: 'Abertura' }], recommendation: 'Repetir o exercício.' }],
      usage: { secret: 'PRIVATE_PROVIDER_SENTINEL' }, providerRequestId: 'PRIVATE_PROVIDER_SENTINEL' };
    await f.db.query('UPDATE evaluation_requests SET context=$2 WHERE id=$1', [evaluationId, { criteria, learner: { name: 'PRIVATE_LEARNER_SENTINEL' }, activity: { text: 'PRIVATE_ACTIVITY_SENTINEL' } }]);
    await f.db.query('UPDATE evaluation_results SET report=$2 WHERE request_id=$1', [evaluationId, report]);
    expect((await get(item.mentor, `${item.base}/${evaluationId}/report`)).statusCode).toBe(404);
    const granted = await f.grant(item.customer, item.base, { kind: 'evaluation_report', evaluationId, parentGrantId: item.grantId }, 1);
    const grantId = granted.materials.grants.find((g: { kind: string }) => g.kind === 'evaluation_report').id;
    for (const action of ['report', 'export']) {
      const response = await get(item.mentor, `${item.base}/${grantId}/${action}`);
      expect(response.statusCode, response.body).toBe(200); expect(response.json()).toMatchObject({ grantId, report: { summary: report.summary, provider: 'mock' }, criteria });
      expect(response.body).not.toMatch(/PRIVATE_|usage|providerRequestId|learner|activity/u);
      expect(response.body).not.toContain(item.customer.userId);
    }
    expect((await get(item.mentor, `${item.base}/${grantId}/media`)).statusCode).toBe(404);
    await f.call(item.customer, `${item.base}/${item.grantId}/revoke`, 'POST', { expectedMaterialsRevision: 2, clientKey: randomUUID() });
    expect((await get(item.mentor, `${item.base}/${grantId}/export`)).statusCode).toBe(403);
  });
  it('revalida revogação depois de aguardar o lock do grant', async () => {
    const item = await setup(), gate = await f.db.pool.connect();
    await gate.query('BEGIN'); await gate.query('SELECT id FROM marketplace_material_grants WHERE id=$1 FOR UPDATE', [item.grantId]);
    const gatePid = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const pending = get(item.mentor, item.path, { range: 'bytes=0-3' });
    try {
      await waitFor(async () => (await f.db.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [gatePid])).rowCount! > 0);
      await gate.query("UPDATE marketplace_material_grants SET revoked_at=clock_timestamp(),revocation_reason='client_revoked' WHERE id=$1", [item.grantId]);
    } finally { await gate.query('COMMIT'); gate.release(); }
    const response = await pending; expect(response.statusCode).toBe(403); expect(response.headers['content-range']).toBeUndefined();
    expect((await f.db.query('SELECT 1 FROM marketplace_material_read_leases WHERE grant_id=$1', [item.grantId])).rowCount).toBe(0);
  });
  it('caps de leitores e notificação pós-commit fecham FDs sem prender conexão SQL', async () => {
    const item = await setup(), target = { orderId: item.order.id, grantId: item.grantId }, open: MarketplaceMaterialReader[] = [];
    try {
      for (let i = 0; i < MATERIAL_READER_LIMITS.actor; i++) open.push(await openMarketplaceMaterialReader(request(item.mentor), target, services));
      const paused = open[0].stream({ start: 0, end: 14 }); paused.pause();
      await expect(openMarketplaceMaterialReader(request(item.mentor), target, services)).rejects.toMatchObject({ statusCode: 429 });
      const revoked = await f.call(item.customer, `${item.base}/${item.grantId}/revoke`, 'POST', { expectedMaterialsRevision: 1, clientKey: randomUUID() });
      expect(revoked.statusCode, revoked.body).toBe(200); expect(open.every(reader => reader.closed)).toBe(true);
      expect(paused.destroyed).toBe(true);
      expect((await f.db.query('SELECT 1 FROM marketplace_material_read_leases WHERE grant_id=$1 AND closed_at IS NULL', [item.grantId])).rowCount).toBe(0);
    } finally { await Promise.all(open.map(reader => reader.close())); }
  });
  it('cancelamento durável por outro processo e deadline curto encerram o leitor', async () => {
    const item = await setup(), reader = await openMarketplaceMaterialReader(request(item.mentor), { orderId: item.order.id, grantId: item.grantId }, services);
    try {
      await f.db.query('UPDATE marketplace_material_read_leases SET cancelled_at=clock_timestamp() WHERE id=$1', [reader.id]);
      await waitFor(() => reader.closed);
    } finally { await reader.close(); }
    const short = await shortGrant(400), timed = await openMarketplaceMaterialReader(request(short.mentor), { orderId: short.order.id, grantId: short.grantId }, services);
    try { await waitFor(() => timed.closed); } finally { await timed.close(); }
    expect((await get(short.mentor, short.path)).statusCode).toBe(403);
  });
  it('deadline vencido na fila global nega antes de tentar abrir arquivo', async () => {
    const item = await shortGrant(400), gate = await f.db.pool.connect();
    await gate.query('BEGIN'); await gate.query("SELECT pg_advisory_xact_lock(hashtextextended(current_database()||':'||current_schema()||':material-readers',54))");
    const pid = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const path = vi.spyOn(f.app.storage, 'path'), pending = get(item.mentor, item.path);
    try {
      await waitFor(async () => (await f.db.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount! > 0);
      await waitFor(async () => (await f.db.query('SELECT 1 FROM marketplace_material_grants WHERE id=$1 AND expires_at<=clock_timestamp()', [item.grantId])).rowCount! > 0);
    } finally { await gate.query('COMMIT'); gate.release(); }
    try { expect((await pending).statusCode).toBe(403); expect(path).not.toHaveBeenCalled(); }
    finally { path.mockRestore(); }
  });
  it('perda de sessão interrompe renovação; notificação usa IDs da DB correta', async () => {
    const item = await setup(), reader = await openMarketplaceMaterialReader(request(item.mentor), { orderId: item.order.id, grantId: item.grantId }, services);
    try {
      await notifyMarketplaceMaterialReaders(f.db, { orderIds: [randomUUID()] }); expect(reader.closed).toBe(false);
      expect((await f.call(item.mentor, '/api/auth/logout', 'POST', {})).statusCode).toBe(204);
      await waitFor(() => reader.closed);
    } finally { await reader.close(); }
  });
  it('exportação que cruza prazo na deduplicação da auditoria não retorna relatório', async () => {
    const item = await shortGrant(1500), evaluationId = await f.evaluation(item.customer, item.media.id, true), grantId = randomUUID();
    await f.db.query('UPDATE evaluation_requests SET context=$2 WHERE id=$1', [evaluationId, { criteria: [
      { id: 'clarity', title: 'Clareza', weight: 1, modality: 'audio', descriptors: ['Um', 'Dois', 'Três', 'Quatro'] },
    ] }]);
    await f.db.query('UPDATE evaluation_results SET report=$2 WHERE request_id=$1', [evaluationId, {
      provider: 'mock', simulated: true, overallLevel: null, rubricVersion: 'synthetic-v1', summary: 'PRIVATE_EXPIRED_REPORT',
      strengths: ['Fala clara.'], practicePlan: ['Praticar.'], observations: [{ criterionId: 'clarity', level: 3,
        rationale: 'Boa organização.', evidence: [], recommendation: 'Repetir o exercício.' }],
    }]);
    await f.db.query(`INSERT INTO marketplace_material_grants(id,org_id,order_id,client_id,mentor_id,resource_type,recording_id,evaluation_id,parent_grant_id,
      purpose,notice_version,granted_at,resource_expires_at,expires_at,materials_revision)
      SELECT $1,org_id,order_id,client_id,mentor_id,'evaluation_report',recording_id,$2,id,purpose,notice_version,
        clock_timestamp(),resource_expires_at,expires_at,materials_revision FROM marketplace_material_grants WHERE id=$3`, [grantId, evaluationId, item.grantId]);
    const gate = await f.db.pool.connect(); await gate.query('BEGIN');
    await gate.query(`INSERT INTO marketplace_material_access_events(org_id,actor_org_id,actor_user_id,order_id,grant_id,action,outcome,bucket)
      VALUES($1,$1,$2,$3,$4,'export','allowed',date_bin('10 minutes',clock_timestamp(),'2000-01-01T00:00:00Z'))`,
    [item.mentor.orgId, item.mentor.userId, item.order.id, grantId]);
    const pid = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const pending = get(item.mentor, `${item.base}/${grantId}/export`);
    try {
      await waitFor(async () => (await f.db.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount! > 0);
      await waitFor(async () => (await f.db.query('SELECT 1 FROM marketplace_material_grants WHERE id=$1 AND expires_at<=clock_timestamp()', [grantId])).rowCount! > 0);
    } finally { await gate.query('COMMIT'); gate.release(); }
    const response = await pending; expect(response.statusCode).toBe(403); expect(response.body).not.toContain('PRIVATE_EXPIRED_REPORT');
    expect((await f.db.query("SELECT 1 FROM marketplace_material_access_events WHERE grant_id=$1 AND outcome='denied' AND reason='grant_expired'", [grantId])).rowCount).toBe(1);
  });
  it('Range só aceita intervalos únicos e inteiros seguros', () => {
    expect(materialByteRange(15, 'bytes=0-999')).toEqual({ start: 0, end: 14, partial: true });
    for (const range of ['bytes=-0', 'bytes=15-', 'bytes=3-1', 'bytes=0-1,4-5', 'bytes=9007199254740992-']) expect(materialByteRange(15, range)).toBeNull();
  });
  it('página de candidatos próprios não disputa locks da aposentadoria em lote', async () => {
    const item = await f.setup(), other = await f.recording(item.customer), [first, second] = [item.media.id, other.id].sort();
    // The presentation order deliberately opposes the UUID order used by retireMedia.
    await f.db.query("UPDATE recordings SET created_at=clock_timestamp()-CASE WHEN id=$1 THEN interval '1 day' ELSE interval '0 days' END WHERE id=ANY($2::uuid[])", [first, [first, second]]);
    const gate = await f.db.pool.connect(); await gate.query('BEGIN');
    await gate.query('SELECT id FROM recordings WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[first, second]]);
    const pending = get(item.customer, `${item.base}/candidates?kind=recording`);
    let status: number | undefined; void pending.then(response => { status = response.statusCode; });
    try {
      await waitFor(() => status !== undefined); expect(status).toBe(200);
    } finally { await gate.query('ROLLBACK'); gate.release(); }
    const response = await pending;
    expect(response.json().candidates.map((candidate: { resource: { recordingId: string } }) => candidate.resource.recordingId)).toEqual([second, first]);
  });
});
