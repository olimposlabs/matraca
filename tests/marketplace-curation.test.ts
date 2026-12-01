import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import type { MarketplaceCurationHistory, MarketplaceCurationKind, MarketplaceCurationResult } from '../server/marketplace-curation-contract.js';
import type { MarketplaceOrder, MarketplacePaymentOutcome } from '../server/marketplace-order-contract.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { createMarketplaceOrderFixture, orders, ownOrders } from './marketplace-order-fixture.js';
import { allServices, completeOffer, offerProfessional } from './mentor-offer-fixture.js';
import { passwordHeaders } from './password-identity-fixture.js';

const endpoint = '/api/backoffice/marketplace/curation';
const directory = '/api/marketplace/mentors', catalog = '/api/marketplace/offers';
const ownRequests = '/api/marketplace/me/requests', board = '/api/marketplace/requests';

describe('AV16 curation of public marketplace content', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  const decisions = new Map<string, () => Promise<MarketplacePaymentOutcome>>();
  beforeAll(async () => {
    f = await createMarketplaceOrderFixture({
      services: allServices,
      paymentOutcome: ({ eventId }) => decisions.get(eventId)?.() ?? 'approved',
    });
  });
  afterAll(async () => { await f?.close(); });

  const command = (action: 'hide' | 'restore', expectedRevision: number, expectedPublicationVersion = 1) => ({
    action, expectedRevision, expectedPublicationVersion, clientKey: randomUUID(), reasonCode: action === 'hide' ? 'temporary_review' : 'review_completed',
  });
  async function decide(operator: JourneyActor, kind: MarketplaceCurationKind, id: string, action: 'hide' | 'restore', revision: number) {
    const target = `${endpoint}/${kind}/${id}`;
    const detail = await f.call(operator, target);
    expect(detail.statusCode, detail.body).toBe(200);
    const { publication } = detail.json<MarketplaceCurationHistory>();
    const response = await f.call(operator, target, 'POST', command(action, revision, publication.version));
    expect(response.statusCode, response.body).toBe(201);
    return response.json<MarketplaceCurationResult>();
  }
  function simulate(customer: JourneyActor, orderId: string, eventId = randomUUID()) {
    return f.call(customer, `${orders}/${orderId}/simulate-payment`, 'POST', { eventId });
  }
  async function addAvatar(mentor: JourneyActor, operator: JourneyActor) {
    const avatarId = await f.asset(mentor, 'avatar');
    const avatarKey = `mentors/${mentor.orgId}/${mentor.userId}/${avatarId}`;
    await f.storage.put(avatarKey, Readable.from(Buffer.from('synthetic image')));
    const profile = await f.read(mentor);
    expect((await f.save(mentor, profile.profile.revision, offerProfessional, avatarId)).statusCode).toBe(200);
    expect((await f.submit(mentor)).statusCode).toBe(200);
    expect((await f.decide(operator, mentor, 'approve')).statusCode).toBe(200);
    return { avatar: `${directory}/${mentor.userId}/avatar`, avatarKey };
  }

  it('requires the backoffice operator and confirmed origin, with compare-and-swap and durable replay', async () => {
    const { customer, mentor, operator } = await f.setup();
    const partner = await f.actor('partner', ['student']);
    const target = `${endpoint}/profile/${mentor.userId}`;
    const { publication } = (await f.call(operator, target)).json<MarketplaceCurationHistory>();
    const first = command('hide', 0, publication.version);
    for (const role of [customer, mentor, partner]) {
      expect((await f.call(role, endpoint)).statusCode).toBe(403);
      expect((await f.call(role, target, 'POST', first)).statusCode).toBe(403);
    }
    expect((await f.app.inject({ method: 'POST', url: target, headers: { host: operator.host, cookie: operator.cookie }, payload: first })).statusCode).toBe(403);
    expect((await f.call(operator, target, 'POST', { ...first, reasonCode: 'review_completed' })).statusCode).toBe(400);
    const second = command('hide', 0, publication.version);
    const parallel = await Promise.all([f.call(operator, target, 'POST', first), f.call(operator, target, 'POST', second)]);
    expect(parallel.map(response => response.statusCode).sort(), parallel.map(response => response.body).join('\n')).toEqual([201, 409]);
    const succeeded = parallel[0].statusCode === 201 ? first : second;
    const hidden = parallel.find(response => response.statusCode === 201)!.json<MarketplaceCurationResult>();
    expect(hidden).toMatchObject({ replay: false, decision: { actorId: operator.userId, revision: 1 }, item: { curation: { hidden: true } } });
    expect((await f.call(operator, target, 'POST', { ...succeeded, reasonCode: 'policy_violation' })).statusCode).toBe(409);
    await decide(operator, 'profile', mentor.userId, 'restore', 1);
    const replay = await f.call(operator, target, 'POST', succeeded);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toMatchObject({ replay: true, decision: hidden.decision, item: { curation: { hidden: false, revision: 2 } } });
    const history = await f.call(operator, `${target}?pageSize=1`);
    expect(history.json()).toMatchObject({ hasMore: true, canChange: true, decisions: [{ action: 'restore', revision: 2 }] });
    expect((await f.call(operator, `${target}?pageSize=1&page=2`)).json()).toMatchObject({
      item: { curation: { revision: 2 } }, hasMore: false, decisions: [hidden.decision],
    });
    await expect(f.db.query("UPDATE marketplace_curation_events SET reason_code='policy_violation' WHERE target_id=$1", [mentor.userId]))
      .rejects.toMatchObject({ code: '23514' });
  });

  it('filters the directory, original avatar, offer list and detail, and demand board before pagination', async () => {
    const { customer, mentor, operator } = await f.setup();
    const olderOffer = await f.offer(mentor), newerOffer = await f.offer(mentor);
    const demand = await f.call(customer, ownRequests, 'POST', { clientKey: randomUUID(), draft: {
      ...newRequestDraft('human_review'), title: 'Apresentação sintética', objective: 'Preparar uma apresentação técnica clara.',
      language: 'Português', privateNotes: 'PRIVATE_CURATED_REQUEST',
    } });
    expect(demand.statusCode, demand.body).toBe(201);
    const request = demand.json<OwnRequest>(), requestPath = `${ownRequests}/${request.id}`;
    const published = await f.call(customer, `${requestPath}/publish`, 'POST', { expectedRevision: request.revision, previewConfirmed: true });
    expect(published.statusCode, published.body).toBe(200);
    const { avatar } = await addAvatar(mentor, operator);
    const publicGet = (url: string) => f.app.inject({ url, headers: { host: customer.host } });

    expect((await publicGet(`${catalog}?pageSize=1`)).json()).toMatchObject({ offers: [{ id: newerOffer.id }], hasMore: true });
    await decide(operator, 'offer', newerOffer.id, 'hide', 0);
    expect((await publicGet(`${catalog}?pageSize=1`)).json()).toMatchObject({ offers: [{ id: olderOffer.id }], hasMore: false });
    expect((await publicGet(`${catalog}/${newerOffer.id}`)).statusCode).toBe(404);
    expect((await f.call(mentor, `/api/marketplace/me/offers/${newerOffer.id}`)).json()).toMatchObject({
      offer: { publicVisible: false, curation: { hidden: true, reasonCode: 'temporary_review' } },
    });
    const correctedDescription = 'Descrição publicada corrigida para revisão da operação.';
    const ownOfferPath = `/api/marketplace/me/offers/${newerOffer.id}`;
    const save = await f.call(mentor, ownOfferPath, 'PUT', {
      expectedRevision: newerOffer.revision, draft: { ...completeOffer(), description: correctedDescription },
    });
    expect(save.statusCode, save.body).toBe(200);
    const update = await f.call(mentor, `${ownOfferPath}/publish`, 'POST', {
      expectedRevision: save.json().offer.revision, policyVersion: newerOffer.published!.document.policyVersion,
    });
    expect(update.statusCode, update.body).toBe(200);
    const operationOfferPath = `${endpoint}/offer/${newerOffer.id}`;
    expect((await f.call(operator, operationOfferPath, 'POST', command('restore', 1, 1))).statusCode).toBe(409);
    expect((await f.call(operator, operationOfferPath)).json()).toMatchObject({ publication: { version: 2, summary: correctedDescription } });
    await decide(operator, 'offer', newerOffer.id, 'restore', 1);
    expect((await publicGet(`${catalog}/${newerOffer.id}`)).statusCode).toBe(200);

    expect((await publicGet(avatar)).statusCode).toBe(200);
    await decide(operator, 'profile', mentor.userId, 'hide', 0);
    expect((await publicGet(directory)).json().mentors).toEqual([]);
    expect((await publicGet(`${directory}/${mentor.userId}`)).statusCode).toBe(404);
    expect((await publicGet(avatar)).statusCode).toBe(404);
    expect((await publicGet(catalog)).json().offers).toEqual([]);
    expect((await f.read(mentor)).curation).toMatchObject({ hidden: true, reasonCode: 'temporary_review' });
    await decide(operator, 'profile', mentor.userId, 'restore', 1);
    expect((await publicGet(avatar)).statusCode).toBe(200);

    expect((await f.call(mentor, `${board}/${request.id}`)).statusCode).toBe(200);
    await decide(operator, 'request', request.id, 'hide', 0);
    expect((await f.call(mentor, board)).json().requests).toEqual([]);
    expect((await f.call(mentor, `${board}/${request.id}`)).statusCode).toBe(404);
    expect((await f.call(mentor, `${board}/${request.id}/proposals/preview`, 'POST', {
      expectedRequestVersion: 1, draft: completeOffer(), validForHours: 12,
    })).statusCode).toBe(404);
    expect((await f.call(customer, requestPath)).json().curation).toMatchObject({ hidden: true, reasonCode: 'temporary_review' });
    const list = await f.call(operator, `${endpoint}?kind=request&visibility=hidden&q=${request.id}`);
    expect(list.json()).toMatchObject({ items: [{ id: request.id, title: 'Apresentação sintética' }], hasMore: false });
    expect(list.body).not.toContain('PRIVATE_CURATED_REQUEST');
    const detail = await f.call(operator, `${endpoint}/request/${request.id}`);
    expect(detail.json()).toMatchObject({ publication: { version: 1, summary: 'Preparar uma apresentação técnica clara.' } });
    expect(detail.body).not.toContain('PRIVATE_CURATED_REQUEST');
    const own = (await f.call(customer, requestPath)).json<OwnRequest>();
    expect((await f.call(customer, `${requestPath}/pause`, 'POST', { expectedRevision: own.revision })).statusCode).toBe(200);
    await decide(operator, 'request', request.id, 'restore', 1);
    expect((await f.call(mentor, `${board}/${request.id}`)).statusCode).toBe(404);
  });

  it('invalidates the old quote and pending checkout after restoration and compensates the late approval once', async () => {
    const { customer, mentor, operator } = await f.setup(), offer = await f.offer(mentor);
    const source = { kind: 'offer' as const, offerId: offer.id, offerVersion: 1 };
    const settled = (await f.create(customer, source)).order;
    const approved = await simulate(customer, settled.id);
    expect(approved.statusCode, approved.body).toBe(200);
    const pending = await f.create(customer, source);
    const eventId = randomUUID();
    let signalStarted!: () => void, resolveOutcome!: (value: MarketplacePaymentOutcome) => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const outcome = new Promise<MarketplacePaymentOutcome>(resolve => { resolveOutcome = resolve; });
    decisions.set(eventId, () => { signalStarted(); return outcome; });
    const payment = simulate(customer, pending.order.id, eventId);
    try {
      await Promise.race([started, payment.then(response => { throw new Error(response.body); })]);
      await decide(operator, 'offer', offer.id, 'hide', 0);
      expect((await f.call(customer, `${orders}/${pending.order.id}`)).json().order.canSimulate).toBe(false);
      expect((await f.call(customer, `${ownOrders}/preview`, 'POST', { source })).statusCode).toBe(409);
      await decide(operator, 'offer', offer.id, 'restore', 1);
      expect((await f.call(customer, ownOrders, 'POST', { ...pending.payload, clientKey: randomUUID() })).statusCode).toBe(409);
      expect((await f.call(customer, `${ownOrders}?focus=waiting`)).json().orders).toContainEqual(expect.objectContaining({
        id: pending.order.id, attention: expect.objectContaining({ action: 'unavailable' }),
      }));
      expect((await f.call(customer, `${orders}/${settled.id}`)).json().order).toMatchObject({
        paymentStatus: 'approved', document: settled.document,
      });
    } finally {
      resolveOutcome('approved');
      decisions.delete(eventId);
      await payment;
    }
    const response = await payment;
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().order).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded', canSimulate: false });
    expect((await simulate(customer, pending.order.id, eventId)).json().replay).toBe(true);
    const ledger = await f.db.query(`SELECT kind,gross_delta_cents FROM marketplace_money_entries WHERE order_id=$1 ORDER BY id`, [pending.order.id]);
    expect(ledger.rows).toHaveLength(2);
    expect(ledger.rows).toEqual(expect.arrayContaining([
      { kind: 'capture', gross_delta_cents: 10000 }, { kind: 'full_refund', gross_delta_cents: -10000 },
    ]));
    const fresh = await f.create(customer, source);
    expect(fresh.preview.previewFingerprint).not.toBe(pending.preview.previewFingerprint);
    const block = await f.db.query(`INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active)
      VALUES($1,$2,$3,false) RETURNING *`, [customer.orgId, mentor.userId, customer.userId]);
    await decide(operator, 'profile', mentor.userId, 'hide', 0);
    await decide(operator, 'profile', mentor.userId, 'restore', 1);
    expect((await f.db.query('SELECT * FROM marketplace_blocks WHERE org_id=$1', [customer.orgId])).rows).toEqual(block.rows);
  });

  it('retains authorized proposal history, invalidates the old selection, and admits a fresh selection', async () => {
    const { customer, mentor, operator } = await f.setup();
    const { proposal, request, held, source } = await f.selection(customer, mentor);
    const { order } = await f.create(customer, source);
    const proposalPath = `/api/marketplace/proposals/${proposal.id}`;
    const message = await f.call(customer, `${proposalPath}/messages`, 'POST', {
      body: 'Mensagem sintética da proposta.', clientKey: randomUUID(), expectedProposalVersion: proposal.version,
    });
    expect(message.statusCode, message.body).toBe(201);
    const report = await f.call(customer, `${proposalPath}/reports`, 'POST', {
      clientKey: randomUUID(), expectedProposalVersion: proposal.version, messageId: null,
      category: 'other', description: 'Denúncia sintética aguardando análise.',
    });
    expect(report.statusCode, report.body).toBe(201);
    expect((await f.call(customer, `${orders}/${order.id}`)).json().order.canSimulate).toBe(true);
    expect((await f.call(customer, `${ownRequests}/${request.id}`)).json().curation.revision).toBe(0);
    await decide(operator, 'request', request.id, 'hide', 0);
    expect((await f.call(customer, `${proposalPath}/messages`)).json()).toMatchObject({
      messages: [{ body: 'Mensagem sintética da proposta.' }], access: { canRead: true, canSend: false },
    });
    expect((await f.call(customer, proposalPath)).json().proposal.eligibleForSelection).toBe(false);
    await decide(operator, 'request', request.id, 'restore', 1);
    const old = (await f.call(customer, `${ownRequests}/${request.id}`)).json<OwnRequest>();
    expect(old.selection).toMatchObject({ id: held.selection.id, status: 'released' });
    expect((await f.call(customer, `${ownOrders}/preview`, 'POST', { source })).statusCode).toBe(409);
    expect((await simulate(customer, order.id)).statusCode).toBe(409);
    const newSelection = await f.call(customer, `${ownRequests}/${request.id}/select`, 'POST', {
      clientKey: randomUUID(), expectedRequestRevision: old.revision, proposalId: proposal.id,
      expectedProposalRevision: proposal.revision, proposalVersion: proposal.version,
    });
    expect(newSelection.statusCode, newSelection.body).toBe(200);
    const reopened = newSelection.json<{ selection: { id: string }; requestRevision: number }>();
    expect(reopened.selection.id).not.toBe(held.selection.id);
    const fresh = await f.create(customer, { ...source, selectionId: reopened.selection.id, requestRevision: reopened.requestRevision });
    const paid = await simulate(customer, fresh.order.id);
    expect(paid.statusCode, paid.body).toBe(200);
    await decide(operator, 'request', request.id, 'hide', 2);
    expect((await f.call(customer, `${orders}/${fresh.order.id}`)).json().order).toMatchObject({
      paymentStatus: 'approved', document: fresh.order.document,
    });
    expect((await f.call(customer, `${ownRequests}/${request.id}`)).json()).toMatchObject({
      effectiveStatus: 'contracted', selection: { id: reopened.selection.id, status: 'converted', orderId: fresh.order.id },
    });
  });

  it('lets privacy removal supersede curatorial restoration while preserving the existing receipt', async () => {
    const { customer, mentor, operator } = await f.setup(), offer = await f.offer(mentor);
    const { avatar, avatarKey } = await addAvatar(mentor, operator);
    const { order } = await f.create(customer, { kind: 'offer', offerId: offer.id, offerVersion: 1 });
    expect((await simulate(customer, order.id)).statusCode).toBe(200);
    await decide(operator, 'profile', mentor.userId, 'hide', 0);
    await decide(operator, 'offer', offer.id, 'hide', 0);
    const scope = { orgId: mentor.orgId, userId: mentor.userId };
    const preview = await privacyPlan(f.db, f.storage, scope);
    await applyPrivacy(f.db, f.storage, scope, preview.fingerprint);
    await applyPrivacy(f.db, f.storage, scope, (await privacyPlan(f.db, f.storage, scope)).fingerprint);
    expect((await f.call(operator, `${endpoint}/profile/${mentor.userId}`, 'POST', command('restore', 1))).statusCode).toBe(404);
    expect((await f.call(operator, `${endpoint}/offer/${offer.id}`, 'POST', command('restore', 1))).statusCode).toBe(404);
    expect((await f.app.inject({ url: avatar, headers: { host: customer.host } })).statusCode).toBe(404);
    await expect(f.storage.info(avatarKey)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await f.call(customer, `${orders}/${order.id}`)).json<{ order: MarketplaceOrder }>().order).toMatchObject({
      finance: order.finance, document: null, source: { available: false },
    });
    expect((await f.db.query('SELECT 1 FROM marketplace_curation_events WHERE owner_id=$1', [mentor.userId])).rowCount).toBe(0);
  });

  it('keeps previous curatorial decisions effective when new decisions are disabled', async () => {
    const { customer, mentor, operator } = await f.setup();
    await decide(operator, 'profile', mentor.userId, 'hide', 0);
    vi.stubEnv('MATRACA_MARKETPLACE_CURATION_CHANGES', '0');
    const rollback = await createApp({ databaseUrl: f.databaseUrl, storageRoot: f.storage.root }).finally(() => vi.unstubAllEnvs());
    try {
      const target = `${endpoint}/profile/${mentor.userId}`, headers = passwordHeaders(operator, operator.cookie);
      const history = await rollback.inject({ url: target, headers });
      expect(history.json()).toMatchObject({ canChange: false, item: { curation: { hidden: true } } });
      expect((await rollback.inject({ method: 'POST', url: target, headers, payload: command('restore', 1) })).statusCode).toBe(404);
      expect((await rollback.inject({ url: `${directory}/${mentor.userId}`, headers: { host: customer.host } })).statusCode).toBe(404);
    } finally {
      await rollback.close();
    }
  });
});
