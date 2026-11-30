import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import { createMarketplaceMaterialFixture } from './marketplace-material-fixture.js';
import { orders } from './marketplace-order-fixture.js';
import type { HumanReviewCommandResult, HumanReviewDocument } from '../server/marketplace-human-review-contract.js';

describe('Financeiro e retenção da avaliação humana iniciada', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceMaterialFixture>>;
  beforeAll(async () => { f = await createMarketplaceMaterialFixture(); });
  afterAll(async () => { await f?.close(); });

  async function start() {
    const data = await f.setup();
    const granted = await f.grant(data.customer, data.base, { kind: 'recording', recordingId: data.media.id });
    const grantId: string = granted.materials.grants[0].id;
    const orderPath = `${orders}/${data.order.id}`;
    const started = await f.call(data.mentor, `${orderPath}/human-review/start`, 'POST', {
      grantId, expectedRevision: 0, clientKey: randomUUID(),
    });
    expect(started.statusCode, started.body).toBe(201);
    return { ...data, grantId, orderPath, review: started.json<HumanReviewCommandResult>().review };
  }

  it('encaminha cancelamento do cliente para a operação pelo pedido com revisão atualizada', async () => {
    const { customer, mentor, operator, order, orderPath, base, grantId } = await start();
    const input = { clientKey: randomUUID(), expectedRevision: order.revision + 1 };
    const cancel = () => f.call(customer, `${orderPath}/cancel`, 'POST', input);
    expect((await cancel()).statusCode).toBe(409);
    input.expectedRevision++;
    const result = await cancel();
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().order).toMatchObject({ status: 'awaiting_inputs', paymentStatus: 'approved', cancellationPending: true, canCancel: false });
    expect((await cancel()).json().replay).toBe(true);
    const read = await f.call(operator, `/api/backoffice/marketplace/orders/${order.id}`);
    expect(read.json().order).toMatchObject({ cancellationPending: true, document: null });
    expect([403, 404]).toContain((await f.call(mentor, `${base}/${grantId}/media`, 'HEAD')).statusCode);
    expect((await f.db.query('SELECT kind FROM marketplace_money_entries WHERE order_id=$1', [order.id])).rows).toEqual([{ kind: 'capture' }]);
  });

  it('honra o estorno integral quando o próprio mentor decide cancelar', async () => {
    const { mentor, order, orderPath } = await start();
    const result = await f.call(mentor, `${orderPath}/cancel`, 'POST', { clientKey: randomUUID(), expectedRevision: order.revision + 2 });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().order).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded', cancellationReason: 'mentor_cancelled', cancellationPending: false });
  });

  it('revogação interrompe o trabalho e expurgo do mentor conserva só o comprovante', async () => {
    const { customer, mentor, order, orderPath, base, grantId, media } = await start();
    const revoked = await f.call(customer, `${base}/${grantId}/revoke`, 'POST', { clientKey: randomUUID(), expectedMaterialsRevision: 1 });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect((await f.call(customer, orderPath)).json().order.cancellationPending).toBe(true);
    const scope = { orgId: mentor.orgId, userId: mentor.userId };
    const plan = await privacyPlan(f.db, f.storage, scope);
    expect(plan.marketplace.humanReviews).toBe(1);
    await applyPrivacy(f.db, f.storage, scope, plan.fingerprint);
    expect((await f.storage.info(media.key)).isFile()).toBe(true);
    for (const table of ['marketplace_human_reviews', 'marketplace_human_review_commands', 'marketplace_human_review_outbox', 'marketplace_material_grants']) {
      expect((await f.db.query(`SELECT 1 FROM ${table} WHERE order_id=$1`, [order.id])).rowCount).toBe(0);
    }
    expect((await f.call(customer, orderPath)).json().order).toMatchObject({ document: null, paymentStatus: 'approved', cancellationPending: true });
  });

  it('retenção da gravação encaminha trabalho ativo sem estorno nem apagar a avaliação', async () => {
    const { customer, orderPath, media, mentor, base, grantId } = await start();
    await f.db.query("UPDATE recordings SET created_at=clock_timestamp()-interval '31 days' WHERE id=$1", [media.id]);
    const plan = await privacyPlan(f.db, f.storage, {});
    await applyPrivacy(f.db, f.storage, {}, plan.fingerprint);
    await expect(f.storage.info(media.key)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await f.call(customer, orderPath)).json().order).toMatchObject({ paymentStatus: 'approved', cancellationPending: true });
    expect((await f.call(mentor, `${orderPath}/human-review`)).json()).toMatchObject({ state: 'in_progress', canDraft: false, canDeliver: false });
    expect([403, 404]).toContain((await f.call(mentor, `${base}/${grantId}/media`, 'HEAD')).statusCode);
  });

  it('expurgo de entrega aceita remove as versões sem abrir cancelamento nem estornar', async () => {
    const { customer, mentor, order, orderPath, review } = await start();
    const path = `${orderPath}/human-review`;
    const document: HumanReviewDocument = { summary: 'Devolutiva de ensaio', strengths: ['Estrutura da abertura'], practicePlan: ['Repetir a abertura'],
      observations: review.draft!.observations.map(item => ({ ...item, rationale: 'Observação de ensaio', recommendation: 'Repetir a prática' })) };
    const command = (expectedRevision: number) => ({ expectedRevision, clientKey: randomUUID() });
    const saved = await f.call(mentor, `${path}/draft`, 'PUT', { ...command(review.revision), document });
    expect(saved.statusCode, saved.body).toBe(200);
    const submitted = await f.call(mentor, `${path}/submit`, 'POST', command(saved.json<HumanReviewCommandResult>().review.revision));
    expect(submitted.statusCode, submitted.body).toBe(201);
    const accepted = await f.call(customer, `${path}/accept`, 'POST', command(submitted.json<HumanReviewCommandResult>().review.revision));
    expect(accepted.statusCode, accepted.body).toBe(200);
    const scope = { orgId: mentor.orgId, userId: mentor.userId };
    const plan = await privacyPlan(f.db, f.storage, scope);
    expect(plan.marketplace.humanReviewDeliveries).toBe(1);
    expect(plan.marketplace.humanReviewNotifications).toBe(2);
    await applyPrivacy(f.db, f.storage, scope, plan.fingerprint);
    expect((await f.call(customer, orderPath)).json().order).toMatchObject({ document: null, paymentStatus: 'approved', cancellationPending: false, canCancel: false });
    expect((await f.call(customer, `${path}/versions/1`)).statusCode).toBe(404);
    expect((await f.db.query('SELECT kind FROM marketplace_money_entries WHERE order_id=$1', [order.id])).rows).toEqual([{ kind: 'capture' }]);
    expect((await f.db.query('SELECT 1 FROM marketplace_human_review_deliveries WHERE order_id=$1', [order.id])).rowCount).toBe(0);
  });
});
