import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConversationFixture } from './marketplace-conversation-fixture.js';
import type { JourneyActor } from './client-journey-fixture.js';
import type { CheckoutPreview, CheckoutSource, MarketplaceOrder, MarketplacePaymentOutcome } from '../server/marketplace-order-contract.js';

const own = '/api/marketplace/me/orders', orders = '/api/marketplace/orders';
describe('AV09: pagamento HTTP e aplicação tardia', () => {
  let f: Awaited<ReturnType<typeof createConversationFixture>>;
  const callbacks = new Map<string, () => MarketplacePaymentOutcome | Promise<MarketplacePaymentOutcome>>();
  const calls = new Map<string, number>();
  beforeAll(async () => {
    f = await createConversationFixture({ marketplaceCheckoutFixture: { services: ['human_review'], paymentOutcome: input => {
      calls.set(input.eventId, (calls.get(input.eventId) ?? 0) + 1);
      return callbacks.get(input.eventId)?.() ?? 'approved';
    } } });
  });
  afterAll(async () => { await f?.close(); });

  async function checkout(customer = f.customer) {
    const negotiation = await f.negotiation(customer), selectionId = await f.reserve(negotiation);
    const revision = (await f.db.query<{ revision: number }>('SELECT revision FROM marketplace_requests WHERE id=$1', [negotiation.requestId])).rows[0].revision;
    const source: CheckoutSource = { kind: 'selection', requestId: negotiation.requestId, proposalId: negotiation.proposalId,
      selectionId, proposalVersion: 1, requestRevision: revision };
    const pre = await f.call(customer, `${own}/preview`, 'POST', { source });
    expect(pre.statusCode, pre.body).toBe(200);
    const preview = pre.json<CheckoutPreview>();
    const created = await f.call(customer, own, 'POST', { source, previewFingerprint: preview.previewFingerprint, clientKey: randomUUID(), termsConfirmed: true });
    expect(created.statusCode, created.body).toBe(201);
    return { order: created.json<{ order: MarketplaceOrder }>().order, source, customer };
  }
  function simulate(actor: JourneyActor, id: string, eventId = randomUUID(), extra: Record<string, unknown> = {}) {
    return f.call(actor, `${orders}/${id}/simulate-payment`, 'POST', { eventId, ...extra });
  }
  const ledger = async (id: string) => (await f.db.query(`SELECT kind,gross_delta_cents AS gross,commission_delta_cents AS commission,
    mentor_delta_cents AS mentor FROM marketplace_money_entries WHERE order_id=$1 ORDER BY created_at,id`, [id])).rows;
  function delayed(eventId: string) {
    let release!: (outcome: MarketplacePaymentOutcome) => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    callbacks.set(eventId, () => { entered(); return new Promise<MarketplacePaymentOutcome>(resolve => { release = resolve; }); });
    return { started, release: (outcome: MarketplacePaymentOutcome) => release(outcome) };
  }

  it('aprovação iniciada antes do cancelamento é compensada sem reabrir pedido ou reserva', async () => {
    const { order, source } = await checkout(), eventId = randomUUID(), adapter = delayed(eventId);
    const pending = simulate(f.customer, order.id, eventId);
    await adapter.started;
    const clientKey = randomUUID();
    const cancelled = await f.call(f.customer, `${orders}/${order.id}/cancel`, 'POST', { clientKey, expectedRevision: order.revision });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json().order).toMatchObject({ status: 'cancelled', paymentStatus: 'cancelled' });
    adapter.release('approved');
    const late = await pending;
    expect(late.statusCode, late.body).toBe(200);
    expect(late.json().order).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded', canSimulate: false, canCancel: false });
    expect(await ledger(order.id)).toMatchObject([{ kind: 'capture', gross: 10000, commission: 1000, mentor: 9000 },
      { kind: 'full_refund', gross: -10000, commission: -1000, mentor: -9000 }]);
    expect((await f.db.query('SELECT status FROM marketplace_requests WHERE id=$1', [source.requestId])).rows[0].status).toBe('open');
    expect((await f.db.query('SELECT status FROM marketplace_selections WHERE id=$1', [source.selectionId])).rows[0].status).toBe('released');
    const replay = await simulate(f.customer, order.id, eventId);
    expect(replay.statusCode).toBe(200); expect(replay.json().replay).toBe(true); expect(calls.get(eventId)).toBe(1);
    expect((await f.call(f.customer, `${orders}/${order.id}/cancel`, 'POST', { clientKey, expectedRevision: order.revision })).json().replay).toBe(true);
  });
  it('body não escolhe resultado; eventos antecipados e usuários alheios não chegam ao adaptador', async () => {
    const { order } = await checkout(), stranger = await f.participant(), foreign = await f.actor('partner', ['student']);
    const eventId = randomUUID();
    expect((await simulate(f.customer, randomUUID(), eventId)).statusCode).toBe(404);
    expect((await simulate(f.mentor, order.id, eventId)).statusCode).toBe(403);
    expect((await simulate(stranger, order.id, eventId)).statusCode).toBe(404);
    expect((await simulate(foreign, order.id, eventId)).statusCode).toBe(404);
    expect((await simulate(f.customer, order.id, eventId, { outcome: 'approved' })).statusCode).toBe(400);
    expect((await simulate(f.customer, order.id, eventId, { priceCents: 1 })).statusCode).toBe(400);
    expect(calls.get(eventId)).toBeUndefined(); expect(await ledger(order.id)).toEqual([]);
    const approved = await simulate(f.customer, order.id, eventId);
    expect(approved.statusCode, approved.body).toBe(200);
    expect((await simulate(f.customer, order.id, eventId)).json()).toMatchObject({ replay: true, order: { status: 'awaiting_inputs' } });
    expect(calls.get(eventId)).toBe(1);
    const next = randomUUID(); expect((await simulate(f.customer, order.id, next)).statusCode).toBe(409); expect(calls.get(next)).toBeUndefined();
    expect((await simulate(stranger, order.id, eventId)).statusCode).toBe(404);
  });
  it('pendência preserva reserva, aprovação contrata uma vez e cancelamento pago não reabre demanda', async () => {
    const { order, source } = await checkout(), eventId = randomUUID();
    const unrelated = async () => (await f.db.query(`SELECT
      (SELECT count(*)::int FROM wallet_entries) AS credits,(SELECT count(*)::int FROM course_enrollments) AS courses,
      (SELECT count(*)::int FROM evaluation_requests) AS evaluations,(SELECT count(*)::int FROM live_evaluation_consents) AS consents,
      (SELECT count(*)::int FROM recordings) AS recordings`)).rows[0];
    const before = await unrelated();
    callbacks.set(eventId, () => 'pending');
    const pending = await simulate(f.customer, order.id, eventId);
    expect(pending.json().order).toMatchObject({ status: 'awaiting_payment', paymentStatus: 'pending', canSimulate: true });
    expect((await f.db.query('SELECT status FROM marketplace_selections WHERE id=$1', [source.selectionId])).rows[0].status).toBe('reserved');
    const approved = await simulate(f.customer, order.id), current = approved.json<{ order: MarketplaceOrder }>().order;
    expect(approved.statusCode, approved.body).toBe(200); expect(current.status).toBe('awaiting_inputs');
    expect((await f.db.query('SELECT status FROM marketplace_requests WHERE id=$1', [source.requestId])).rows[0].status).toBe('contracted');
    expect((await f.db.query('SELECT status FROM marketplace_selections WHERE id=$1', [source.selectionId])).rows[0].status).toBe('converted');
    const cancelled = await f.call(f.customer, `${orders}/${order.id}/cancel`, 'POST', { clientKey: randomUUID(), expectedRevision: current.revision });
    expect(cancelled.statusCode, cancelled.body).toBe(200); expect(cancelled.json().order.paymentStatus).toBe('refunded');
    expect((await f.db.query('SELECT status FROM marketplace_requests WHERE id=$1', [source.requestId])).rows[0].status).toBe('contracted');
    expect(await unrelated()).toEqual(before);
    expect((await f.call(f.mentor, `/api/recordings?studentId=${f.customer.userId}`)).statusCode).toBe(403);
  });
  it('sessão revogada durante o adaptador não perde o fato financeiro tardio', async () => {
    const customer = await f.participant(), { order } = await checkout(customer), eventId = randomUUID(), adapter = delayed(eventId);
    const pending = simulate(customer, order.id, eventId); await adapter.started;
    expect((await f.call(customer, '/api/auth/logout', 'POST', {})).statusCode).toBe(204);
    adapter.release('approved');
    const result = await pending;
    expect(result.statusCode).toBe(401);
    expect(await ledger(order.id)).toHaveLength(2);
    expect((await f.db.query('SELECT status FROM marketplace_payments WHERE order_id=$1', [order.id])).rows[0].status).toBe('refunded');
  });
});
