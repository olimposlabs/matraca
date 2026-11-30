import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMarketplaceMaterialFixture } from './marketplace-material-fixture.js';
import type { HumanReviewDocument, HumanReviewView } from '../server/marketplace-human-review-contract.js';

describe('AV11: fronteira HTTP e material da avaliação humana', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceMaterialFixture>>;
  beforeAll(async () => { f = await createMarketplaceMaterialFixture(); });
  afterAll(async () => { await f?.close(); });
  async function prepare() {
    const item = await f.setup(), grant = await f.grant(item.customer, item.base, { kind: 'recording', recordingId: item.media.id });
    return { ...item, grantId: grant.materials.grants[0].id as string, reviewPath: `/api/marketplace/orders/${item.order.id}/human-review` };
  }
  async function begun() {
    const item = await prepare();
    const response = await f.call(item.mentor, `${item.reviewPath}/start`, 'POST', { grantId: item.grantId, expectedRevision: 0, clientKey: randomUUID() });
    expect(response.statusCode, response.body).toBe(201);
    return { ...item, view: response.json<{ review: HumanReviewView }>().review };
  }
  function document(view: HumanReviewView): HumanReviewDocument {
    return { summary: 'HUMAN_PRIVATE_SUMMARY', strengths: ['Clareza.'], practicePlan: ['Repetir a abertura.'], observations: view.context!.criteria.map(criterion => ({
      criterionId: criterion.id, level: criterion.observable ? 3 : null,
      rationale: criterion.observable ? 'Mensagem clara.' : 'Evidência insuficiente nesta modalidade.', recommendation: 'Praticar novamente.',
      evidence: criterion.observable ? [{ startUs: 0, endUs: Math.min(100000, view.context!.durationSeconds * 1_000_000), label: 'Abertura.' }] : [],
    })) };
  }
  async function delivered() {
    const item = await begun(), saved = await f.call(item.mentor, `${item.reviewPath}/draft`, 'PUT', {
      expectedRevision: item.view.revision, clientKey: randomUUID(), document: document(item.view),
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const response = await f.call(item.mentor, `${item.reviewPath}/submit`, 'POST', {
      expectedRevision: saved.json().review.revision, clientKey: randomUUID(),
    });
    expect(response.statusCode, response.body).toBe(201);
    return { ...item, view: response.json<{ review: HumanReviewView }>().review };
  }

  it('não aceita cliente, estranho, professor ou operador como autor contratado', async () => {
    const item = await prepare(), teacher = await item.person(['teacher']);
    const body = { grantId: item.grantId, expectedRevision: 0, clientKey: randomUUID() };
    expect((await f.call(item.customer, `${item.reviewPath}/start`, 'POST', body)).statusCode).toBe(403);
    expect((await f.call(item.stranger, `${item.reviewPath}/start`, 'POST', body)).statusCode).toBe(404);
    for (const actor of [teacher, item.operator]) {
      expect((await f.call(actor, item.reviewPath)).statusCode).toBe(403);
      expect((await f.call(actor, `${item.reviewPath}/start`, 'POST', body)).statusCode).toBe(403);
    }
    expect((await f.db.query('SELECT 1 FROM marketplace_human_reviews WHERE order_id=$1', [item.order.id])).rowCount).toBe(0);
  });
  it('UUID de outra organização, outro pedido ou gravação não substitui concessão literal', async () => {
    const item = await prepare(), other = await prepare();
    for (const grantId of [item.media.id, other.grantId]) {
      expect((await f.call(item.mentor, `${item.reviewPath}/start`, 'POST', { grantId, expectedRevision: 0, clientKey: randomUUID() })).statusCode).toBe(404);
    }
    expect((await f.call(other.mentor, item.reviewPath)).statusCode).toBe(404);
    const evaluationId = await f.evaluation(item.customer, item.media.id, true);
    const child = await f.grant(item.customer, item.base, { kind: 'evaluation_report', evaluationId, parentGrantId: item.grantId }, 1);
    const grantId = child.materials.grants.find((value: { kind: string }) => value.kind === 'evaluation_report').id;
    expect((await f.call(item.mentor, `${item.reviewPath}/start`, 'POST', { grantId, expectedRevision: 0, clientKey: randomUUID() })).statusCode).toBe(404);
    expect((await f.db.query('SELECT human_review_work_started_at FROM marketplace_orders WHERE id=$1', [item.order.id])).rows[0].human_review_work_started_at).toBeNull();
  });
  it.each(['missing', 'expired', 'revoked'] as const)('não inicia trabalho com material %s', async reason => {
    const item = await prepare();
    if (reason === 'missing') await f.storage.remove(item.media.key);
    if (reason === 'expired') await f.db.query("UPDATE recordings SET created_at=clock_timestamp()-interval '31 days' WHERE id=$1", [item.media.id]);
    if (reason === 'revoked') await f.call(item.customer, `${item.base}/${item.grantId}/revoke`, 'POST', { expectedMaterialsRevision: 1, clientKey: randomUUID() });
    const response = await f.call(item.mentor, `${item.reviewPath}/start`, 'POST', { grantId: item.grantId, expectedRevision: 0, clientKey: randomUUID() });
    expect(response.statusCode, response.body).toBe(403);
    expect((await f.db.query('SELECT human_review_work_started_at FROM marketplace_orders WHERE id=$1', [item.order.id])).rows[0].human_review_work_started_at).toBeNull();
    expect((await f.db.query('SELECT 1 FROM marketplace_human_reviews WHERE order_id=$1', [item.order.id])).rowCount).toBe(0);
  });
  it('revalida concessão depois do lock, sem marcar trabalho nem criar rascunho', async () => {
    const item = await prepare(), gate = await f.db.pool.connect();
    await gate.query('BEGIN'); await gate.query('SELECT id FROM marketplace_material_grants WHERE id=$1 FOR UPDATE', [item.grantId]);
    const pid = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const pending = f.call(item.mentor, `${item.reviewPath}/start`, 'POST', { grantId: item.grantId, expectedRevision: 0, clientKey: randomUUID() });
    try {
      await expect.poll(async () => (await f.db.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount, { interval: 10, timeout: 3000 }).toBeGreaterThan(0);
      await gate.query("UPDATE marketplace_material_grants SET revoked_at=clock_timestamp(),revocation_reason='client_revoked' WHERE id=$1", [item.grantId]);
    } finally { await gate.query('COMMIT'); gate.release(); }
    expect((await pending).statusCode).toBe(403);
    expect((await f.db.query('SELECT 1 FROM marketplace_human_reviews WHERE order_id=$1', [item.order.id])).rowCount).toBe(0);
  });
  it('rascunho é privado e a entrega humana não usa relatório ou créditos de IA', async () => {
    const item = await begun(), payload = { expectedRevision: item.view.revision, clientKey: randomUUID(), document: document(item.view) };
    const saved = await f.call(item.mentor, `${item.reviewPath}/draft`, 'PUT', payload);
    expect(saved.statusCode, saved.body).toBe(200);
    const customer = await f.call(item.customer, item.reviewPath);
    expect(customer.json()).toMatchObject({ draft: null, latest: null }); expect(customer.body).not.toContain('HUMAN_PRIVATE_SUMMARY');
    expect((await f.call(item.customer, `${item.reviewPath}/versions/1`)).statusCode).toBe(404);
    expect((await f.call(item.mentor, item.reviewPath)).body).toContain('HUMAN_PRIVATE_SUMMARY');
    const published = await f.call(item.mentor, `${item.reviewPath}/submit`, 'POST', { expectedRevision: saved.json().review.revision, clientKey: randomUUID() });
    expect(published.statusCode, published.body).toBe(201);
    expect((await f.call(item.customer, `${item.reviewPath}/versions/1`)).json()).toMatchObject({ version: 1, document: { summary: 'HUMAN_PRIVATE_SUMMARY' } });
    for (const table of ['evaluation_requests', 'wallet_entries']) expect((await f.db.query(`SELECT 1 FROM ${table} WHERE org_id=$1`, [item.customer.orgId])).rowCount).toBe(0);
  });
  it('revogar a mídia bloqueia alterações, mantendo a versão entregue autorizada', async () => {
    const item = await delivered();
    await f.call(item.customer, `${item.base}/${item.grantId}/revoke`, 'POST', { expectedMaterialsRevision: 1, clientKey: randomUUID() });
    expect((await f.call(item.mentor, `${item.base}/${item.grantId}/media`)).statusCode).toBe(403);
    const clarification = await f.call(item.customer, `${item.reviewPath}/clarification`, 'POST', { expectedRevision: item.view.revision, clientKey: randomUUID(), message: 'Pode esclarecer a abertura?' });
    expect(clarification.statusCode).toBe(403);
    expect((await f.call(item.customer, `${item.reviewPath}/versions/1`)).statusCode).toBe(200);
    expect((await f.call(item.mentor, `${item.reviewPath}/versions/1`)).statusCode).toBe(200);
  });
  it('perda física entre rascunho e envio não publica uma entrega', async () => {
    const item = await begun(), saved = await f.call(item.mentor, `${item.reviewPath}/draft`, 'PUT', {
      expectedRevision: item.view.revision, clientKey: randomUUID(), document: document(item.view),
    });
    expect(saved.statusCode, saved.body).toBe(200);
    await f.storage.remove(item.media.key);
    const response = await f.call(item.mentor, `${item.reviewPath}/submit`, 'POST', {
      expectedRevision: saved.json().review.revision, clientKey: randomUUID(),
    });
    expect(response.statusCode).toBe(403);
    expect((await f.db.query('SELECT 1 FROM marketplace_human_review_deliveries WHERE order_id=$1', [item.order.id])).rowCount).toBe(0);
    expect((await f.call(item.customer, item.reviewPath)).json()).toMatchObject({ latest: null, draft: null });
  });
  it('conserva entrega após pedido de cancelamento, sem raw ou nova aceitação', async () => {
    const item = await delivered(), path = `/api/marketplace/orders/${item.order.id}`;
    const before = (await f.call(item.customer, path)).json().order;
    const cancelled = await f.call(item.customer, `${path}/cancel`, 'POST', { expectedRevision: before.revision, clientKey: randomUUID() });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect((await f.call(item.mentor, `${item.base}/${item.grantId}/media`)).statusCode).toBe(403);
    expect((await f.call(item.customer, `${item.reviewPath}/versions/1`)).statusCode).toBe(200);
    expect((await f.call(item.customer, `${item.reviewPath}/accept`, 'POST', { expectedRevision: item.view.revision, clientKey: randomUUID() })).statusCode).toBe(409);
  });
  it('bloqueio protege a leitura do mentor e marcador de remoção nega ambas as partes', async () => {
    const item = await delivered();
    await f.db.query('INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active) VALUES($1,$2,$3,true)', [item.customer.orgId, item.customer.userId, item.mentor.userId]);
    expect((await f.call(item.mentor, `${item.reviewPath}/versions/1`)).statusCode).toBe(404);
    expect((await f.call(item.customer, `${item.reviewPath}/versions/1`)).statusCode).toBe(200);
    await f.db.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1', [item.mentor.userId]);
    const denied = await f.call(item.customer, `${item.reviewPath}/versions/1`);
    expect(denied.statusCode).toBe(404); expect(denied.body).not.toContain('HUMAN_PRIVATE_SUMMARY');
    expect((await f.call(item.mentor, `${item.reviewPath}/versions/1`)).statusCode).toBe(401);
  });
  it('rejeita campos extras, versão inválida e NUL antes da persistência', async () => {
    const item = await begun();
    expect((await f.call(item.mentor, `${item.reviewPath}/versions/0`)).statusCode).toBe(400);
    expect((await f.call(item.mentor, `${item.reviewPath}/submit`, 'POST', { expectedRevision: 1, clientKey: randomUUID(), authorId: item.mentor.userId })).statusCode).toBe(400);
    expect((await f.call(item.mentor, `${item.reviewPath}/draft`, 'PUT', { expectedRevision: 1, clientKey: randomUUID(), document: { ...document(item.view), summary: 'Inválido\u0000' } })).statusCode).toBe(400);
  });
});
