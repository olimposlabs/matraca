import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMarketplaceOrderFixture, orders, ownOrders } from './marketplace-order-fixture.js';
import type { MarketplacePaymentOutcome } from '../server/marketplace-order-contract.js';

describe('Pré-requisitos para contratar avaliação humana', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  const callbacks = new Map<string, () => Promise<MarketplacePaymentOutcome>>();
  beforeAll(async () => {
    f = await createMarketplaceOrderFixture({ services: ['human_review'], requireHumanReviewMedia: true,
      paymentOutcome: input => callbacks.get(input.eventId)?.() ?? 'approved' });
  });
  afterAll(async () => { await f?.close(); });

  it('exige mídia própria com prazo e bytes válidos sem exigir avaliação ou crédito de IA', async () => {
    const { customer, mentor, stranger } = await f.setup();
    const offer = await f.offer(mentor);
    const source = { kind: 'offer', offerId: offer.id, offerVersion: 1 } as const;
    const preview = () => f.call(customer, `${ownOrders}/preview`, 'POST', { source });
    await f.recording(stranger);
    expect((await preview()).statusCode).toBe(409);
    const expiring = await f.recording(customer);
    await f.db.query("UPDATE recordings SET created_at=now()-interval '29 days' WHERE id=$1", [expiring.id]);
    expect((await preview()).statusCode).toBe(409);
    const absent = await f.recording(customer);
    await f.storage.remove(absent.key);
    expect((await preview()).statusCode).toBe(409);
    await f.recording(customer);
    const { order } = await f.create(customer, source);
    const payment = await f.call(customer, `${orders}/${order.id}/simulate-payment`, 'POST', { eventId: randomUUID() });
    expect(payment.statusCode, payment.body).toBe(200);
    expect(payment.json().order).toMatchObject({ status: 'awaiting_inputs', paymentStatus: 'approved' });
    for (const table of ['evaluation_requests', 'wallet_entries', 'marketplace_material_grants']) {
      expect((await f.db.query(`SELECT count(*)::int AS count FROM ${table} WHERE org_id=$1`, [customer.orgId])).rows[0].count).toBe(0);
    }
    expect(payment.body).not.toContain('Objetivo privado');
  });

  it('revalida na confirmação e antes de iniciar o simulador', async () => {
    const { customer, mentor } = await f.setup();
    const offer = await f.offer(mentor);
    const source = { kind: 'offer', offerId: offer.id, offerVersion: 1 } as const;
    const media = await f.recording(customer);
    const preview = await f.preview(customer, source);
    await f.storage.remove(media.key);
    const payload = { source, previewFingerprint: preview.previewFingerprint, clientKey: randomUUID(), termsConfirmed: true };
    expect((await f.call(customer, ownOrders, 'POST', payload)).statusCode).toBe(409);
    const valid = await f.recording(customer);
    const { order } = await f.create(customer, source);
    await f.storage.remove(valid.key);
    const eventId = randomUUID();
    let called = false;
    callbacks.set(eventId, async () => { called = true; return 'approved'; });
    expect((await f.call(customer, `${orders}/${order.id}/simulate-payment`, 'POST', { eventId })).statusCode).toBe(409);
    expect(called).toBe(false);
    expect((await f.call(customer, `${orders}/${order.id}`)).json().order.paymentStatus).toBe('pending');
  });

  it('compensa aprovação tardia após perda da mídia sem contratar a proposta', async () => {
    const { customer, mentor } = await f.setup();
    const { source } = await f.selection(customer, mentor);
    expect((await f.call(customer, `${ownOrders}/preview`, 'POST', { source })).statusCode).toBe(409);
    const media = await f.recording(customer);
    const { order } = await f.create(customer, source);
    const eventId = randomUUID();
    let started!: () => void, release!: (outcome: MarketplacePaymentOutcome) => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    callbacks.set(eventId, () => { started(); return new Promise(resolve => { release = resolve; }); });
    const pay = () => f.call(customer, `${orders}/${order.id}/simulate-payment`, 'POST', { eventId });
    const pending = pay();
    await entered;
    try { await f.storage.remove(media.key); }
    finally { release('approved'); }
    const response = await pending;
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().order).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded', cancellationReason: 'material_unavailable' });
    expect((await pay()).json().replay).toBe(true);
    expect((await f.db.query('SELECT status FROM marketplace_requests WHERE id=$1', [source.requestId])).rows[0].status).not.toBe('contracted');
    const ledger = (await f.db.query('SELECT gross_delta_cents AS amount FROM marketplace_money_entries WHERE order_id=$1 ORDER BY amount', [order.id])).rows;
    expect(ledger).toEqual([{ amount: -order.finance.grossCents }, { amount: order.finance.grossCents }]);
  });
});
