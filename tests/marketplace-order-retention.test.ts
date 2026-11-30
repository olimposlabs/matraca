import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import { marketplaceMoneySnapshot } from '../server/marketplace-payment-policy.js';
import type { CheckoutPreview, CheckoutSource, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { OwnOffer } from '../server/mentor-offers.js';
import { createConversationFixture } from './marketplace-conversation-fixture.js';

const orders = '/api/marketplace/me/orders';
const detail = (id: string) => `/api/marketplace/orders/${id}`;
let f: Awaited<ReturnType<typeof createConversationFixture>>;

beforeEach(async () => {
  f = await createConversationFixture({ marketplaceCheckoutFixture: { services: ['human_review'] } });
});
afterEach(async () => { await f?.close(); });

async function createOrder(source: CheckoutSource) {
  const preview = await f.call(f.customer, `${orders}/preview`, 'POST', { source });
  expect(preview.statusCode).toBe(200);
  const input = { source, previewFingerprint: preview.json<CheckoutPreview>().previewFingerprint, clientKey: randomUUID(), termsConfirmed: true };
  const created = await f.call(f.customer, orders, 'POST', input);
  expect(created.statusCode).toBe(201);
  return { order: created.json<{ order: MarketplaceOrder }>().order, input };
}

async function liveOffer(mentor = f.mentor) {
  const created = await f.create(mentor);
  const draft = created.json<{ offer: OwnOffer }>().offer;
  const published = await f.publish(mentor, draft);
  expect(published.statusCode).toBe(200);
  const offer = published.json<{ offer: OwnOffer }>().offer;
  return { offer, source: { kind: 'offer', offerId: offer.id, offerVersion: offer.published!.version } as const };
}

it('converte a reserva e estorna o comprovante ao expurgar mentor sem perfil de cliente', async () => {
  const negotiation = await f.negotiation();
  const selectionId = await f.reserve(negotiation);
  const created = await createOrder({ kind: 'selection', requestId: negotiation.requestId, selectionId,
    proposalId: negotiation.proposalId, proposalVersion: 1, requestRevision: 2 });
  const eventId = randomUUID();
  const payment = await f.call(f.customer, `${detail(created.order.id)}/simulate-payment`, 'POST', { eventId });
  expect(payment.statusCode).toBe(200);
  expect(payment.json().order).toMatchObject({ status: 'awaiting_inputs', paymentStatus: 'approved', revision: 2 });
  expect((await f.call(f.customer, negotiation.path)).json().proposal)
    .toMatchObject({ status: 'accepted', selection: { status: 'converted', orderId: created.order.id } });

  const scope = { orgId: f.mentor.orgId, userId: f.mentor.userId };
  const first = await privacyPlan(f.db, f.storage, scope);
  expect(first.marketplace.orderDocuments).toBe(1);
  await applyPrivacy(f.db, f.storage, scope, first.fingerprint);
  const receipt = await f.call(f.customer, detail(created.order.id));
  expect(receipt.statusCode).toBe(200);
  expect(receipt.json().order).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded', revision: 3,
    source: { kind: 'selection', available: false }, document: null, cancellationReason: 'privacy_removed',
    finance: created.order.finance });
  expect((await f.call(f.mentor, detail(created.order.id))).statusCode).toBe(401);
  expect((await f.call(f.customer, negotiation.path)).statusCode).toBe(404);
  expect((await f.call(f.customer, orders, 'POST', created.input)).json().replay).toBe(true);
  const ledger = (await f.db.query(`SELECT kind,gross_delta_cents,commission_delta_cents,mentor_delta_cents
    FROM marketplace_money_entries WHERE order_id=$1 ORDER BY kind`, [created.order.id])).rows;
  expect(ledger).toEqual([
    { kind: 'capture', gross_delta_cents: 10000, commission_delta_cents: 1000, mentor_delta_cents: 9000 },
    { kind: 'full_refund', gross_delta_cents: -10000, commission_delta_cents: -1000, mentor_delta_cents: -9000 },
  ]);
  const second = await privacyPlan(f.db, f.storage, scope);
  expect(second.marketplace.orderDocuments).toBe(0);
  await applyPrivacy(f.db, f.storage, scope, second.fingerprint);
  expect((await f.db.query('SELECT 1 FROM marketplace_money_entries WHERE order_id=$1', [created.order.id])).rowCount).toBe(2);
});

it('fecha pedido pendente ao remover cliente, conservando somente os fatos exibidos no comprovante do mentor', async () => {
  const mentor = await f.anotherMentor();
  const { source } = await liveOffer(mentor);
  const created = await createOrder(source);
  const scope = { orgId: f.customer.orgId, userId: f.customer.userId };
  const plan = await privacyPlan(f.db, f.storage, scope);
  expect(plan.marketplace.orderDocuments).toBe(1);
  await applyPrivacy(f.db, f.storage, scope, plan.fingerprint);
  expect((await f.call(f.customer, detail(created.order.id))).statusCode).toBe(401);
  const receipt = await f.call(mentor, detail(created.order.id));
  expect(receipt.statusCode).toBe(200);
  expect(receipt.json().order).toMatchObject({ status: 'cancelled', paymentStatus: 'cancelled',
    document: null, source: { kind: 'offer', available: false }, canCancel: false });
  expect((await f.db.query('SELECT 1 FROM marketplace_money_entries WHERE order_id=$1', [created.order.id])).rowCount).toBe(0);
});

it('limpa um documento no horizonte de 365 dias sem reconstruí-lo pela oferta ainda publicada', async () => {
  const customer = await f.participant();
  const mentor = await f.anotherMentor();
  const { offer, source } = await liveOffer(mentor);
  const id = randomUUID();
  const document = offer.published!.document;
  const money = marketplaceMoneySnapshot(document.priceCents);
  await f.db.transaction(async client => {
    await client.query(`INSERT INTO marketplace_orders
      (id,org_id,client_id,mentor_id,service_type,source_kind,offer_id,offer_version,currency,gross_cents,commission_bps,commission_cents,
       mentor_cents,policy_version,client_key,fingerprint,created_at,updated_at,checkout_expires_at,content_expires_at)
      SELECT $1,$2,$3,$4,'human_review','offer',$5,$6,'BRL',$7,$8,$9,$10,$11,$12,repeat('c',64),
        stamp.at,stamp.at,stamp.at+interval '15 minutes',stamp.at+interval '365 days'
      FROM (SELECT clock_timestamp()-interval '366 days' AS at) stamp`,
    [id, customer.orgId, customer.userId, mentor.userId, source.offerId, source.offerVersion,
      money.grossCents, money.commissionBps, money.commissionCents, money.mentorCents, money.policyVersion, randomUUID()]);
    await client.query('INSERT INTO marketplace_order_documents(org_id,order_id,document) VALUES($1,$2,$3)', [customer.orgId, id, document]);
    await client.query('INSERT INTO marketplace_payments(org_id,order_id) VALUES($1,$2)', [customer.orgId, id]);
  });
  const before = await f.call(customer, detail(id));
  expect(before.json().order).toMatchObject({ document: null, source: { kind: 'offer', available: false }, canSimulate: false });
  const plan = await privacyPlan(f.db, f.storage, {});
  expect(plan.marketplace.orderDocuments).toBe(1);
  await applyPrivacy(f.db, f.storage, {}, plan.fingerprint);
  const after = await f.call(customer, detail(id));
  expect(after.json().order).toMatchObject({ status: 'cancelled', paymentStatus: 'cancelled',
    source: { kind: 'offer', available: false }, document: null, finance: money });
  expect((await f.call(customer, `/api/marketplace/offers/${source.offerId}`)).statusCode).toBe(200);
});
