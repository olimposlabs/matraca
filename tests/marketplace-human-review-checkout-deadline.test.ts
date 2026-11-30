import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMarketplaceOrderFixture, orders } from './marketplace-order-fixture.js';

let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>, adapterCalls: number;
beforeEach(async () => {
  adapterCalls = 0;
  f = await createMarketplaceOrderFixture({ services: ['human_review'], requireHumanReviewMedia: true,
    paymentOutcome: async () => { adapterCalls++; return 'approved' as const; } });
});
afterEach(async () => { await f?.close(); });

it.each(['before_adapter', 'approval'] as const)('revalida prazo do checkout após stat em %s', async stage => {
  const { customer, mentor } = await f.setup(); await f.recording(customer);
  const offer = await f.offer(mentor), original = await f.create(customer, { kind: 'offer', offerId: offer.id, offerVersion: 1 });
  const orderId = randomUUID();
  // A new immutable fixture order has a short real PostgreSQL deadline; production timestamps are never rewritten.
  await f.db.query(`INSERT INTO marketplace_orders SELECT (jsonb_populate_record(NULL::marketplace_orders,
    to_jsonb(o)||jsonb_build_object('id',$2::uuid,'client_key',$3::uuid,'checkout_expires_at',clock_timestamp()+interval '1500 milliseconds'))).*
    FROM marketplace_orders o WHERE id=$1`, [original.order.id, orderId, randomUUID()]);
  await f.db.query('INSERT INTO marketplace_payments(org_id,order_id) VALUES($1,$2)', [customer.orgId, orderId]);
  await f.db.query('INSERT INTO marketplace_order_documents(org_id,order_id,document) SELECT org_id,$2,document FROM marketplace_order_documents WHERE order_id=$1', [original.order.id, orderId]);
  let entered!: () => void, release!: () => void, calls = 0;
  const waiting = new Promise<void>(resolve => { entered = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
  const realInfo = f.app.storage.info.bind(f.app.storage);
  const info = vi.spyOn(f.app.storage, 'info').mockImplementation(async key => {
    const result = await realInfo(key);
    if (++calls === (stage === 'before_adapter' ? 1 : 2)) { entered(); await barrier; }
    return result;
  });
  const eventId = randomUUID(), pending = f.call(customer, `${orders}/${orderId}/simulate-payment`, 'POST', { eventId });
  void pending.then(() => {});
  try {
    await waiting;
    await expect.poll(async () => (await f.db.query('SELECT checkout_expires_at<=clock_timestamp() AS expired FROM marketplace_orders WHERE id=$1', [orderId])).rows[0].expired,
      { timeout: 3000, interval: 10 }).toBe(true);
  } finally { release(); }
  try {
    const response = await pending;
    expect(adapterCalls).toBe(stage === 'before_adapter' ? 0 : 1);
    if (stage === 'before_adapter') {
      expect(response.statusCode).toBe(409);
      expect((await f.db.query('SELECT 1 FROM marketplace_payment_events WHERE order_id=$1', [orderId])).rowCount).toBe(0);
    } else {
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().order).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded', cancellationReason: 'checkout_expired' });
      expect((await f.db.query('SELECT kind,gross_delta_cents AS amount FROM marketplace_money_entries WHERE order_id=$1 ORDER BY amount', [orderId])).rows)
        .toEqual([{ kind: 'full_refund', amount: -original.order.finance.grossCents }, { kind: 'capture', amount: original.order.finance.grossCents }]);
      expect((await f.call(customer, `${orders}/${orderId}/simulate-payment`, 'POST', { eventId })).json().replay).toBe(true);
    }
  } finally { info.mockRestore(); }
});
