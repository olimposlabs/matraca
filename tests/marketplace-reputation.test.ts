import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JourneyActor } from './client-journey-fixture.js';
import { createMarketplaceOrderFixture, orders } from './marketplace-order-fixture.js';
import { newHumanReviewDraft, type HumanReviewView } from '../server/marketplace-human-review-contract.js';
import type { MaterialPreview } from '../server/marketplace-material-contract.js';
import type {
  MarketplaceOrderReputationView, MarketplaceReputationModeration, MarketplaceReputationReportsPage, PublicMarketplaceReputation,
} from '../server/marketplace-reputation-contract.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';

const moderation = '/api/backoffice/marketplace/reputation';
const publicComment = 'O retorno sintético me ajudou a organizar a apresentação.';
const publicReply = 'Obrigado por compartilhar sua experiência sintética.';

describe('AV16 marketplace reputation', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  let fixed: number | null = null;
  beforeAll(async () => {
    f = await createMarketplaceOrderFixture({ services: ['human_review'] }, { offsetMs: now => fixed === null ? 0 : fixed - now.getTime() });
  });
  beforeEach(() => { fixed = null; });
  afterAll(async () => { await f?.close(); });

  async function orderFor(customer: JourneyActor, mentor: JourneyActor, origin: 'offer' | 'selection' = 'offer') {
    const source = origin === 'selection' ? (await f.selection(customer, mentor)).source : {
      kind: 'offer' as const, offerId: (await f.offer(mentor)).id, offerVersion: 1,
    };
    const { order } = await f.create(customer, source);
    const path = `${orders}/${order.id}`;
    return { order, path, reputation: path + '/reputation' };
  }
  type Order = Awaited<ReturnType<typeof orderFor>>;

  async function capture(customer: JourneyActor, item: Order) {
    const payment = await f.call(customer, item.path + '/simulate-payment', 'POST', { eventId: randomUUID() });
    expect(payment.statusCode, payment.body).toBe(200);
  }

  async function deliver(customer: JourneyActor, mentor: JourneyActor, item: Order) {
    const media = await f.recording(customer);
    const mats = item.path + '/materials';
    const share = { resource: { kind: 'recording', recordingId: media.id }, expectedMaterialsRevision: 0 };
    const preview = (await f.call(customer, mats + '/preview', 'POST', share)).json<MaterialPreview>();
    expect(preview.available).toBe(true);
    const grant = await f.call(customer, mats + '/grants', 'POST', { ...share, previewFingerprint: preview.previewFingerprint,
      noticeVersion: preview.noticeVersion, consentConfirmed: true, clientKey: randomUUID() });
    expect(grant.statusCode, grant.body).toBe(201);
    const path = item.path + '/human-review';
    const started = await f.call(mentor, path + '/start', 'POST', {
      grantId: grant.json().materials.grants[0].id, expectedRevision: 0, clientKey: randomUUID(),
    });
    expect(started.statusCode, started.body).toBe(201);
    const { review } = started.json<{ review: HumanReviewView }>();
    const document = newHumanReviewDraft(review.context!);
    document.summary = 'DETALHES_RESERVADOS_DO_ATENDIMENTO';
    document.strengths = ['A abertura ficou clara.'];
    document.practicePlan = ['Ensaiar uma pausa antes da transição.'];
    for (const observation of document.observations) {
      observation.level = review.context!.criteria.find(item => item.id === observation.criterionId)!.observable ? 3 : null;
      observation.rationale = 'Critério observado na gravação sintética.';
      observation.recommendation = 'Repetir a primeira frase em outro ritmo.';
    }
    const draft = await f.call(mentor, path + '/draft', 'PUT', { document, expectedRevision: review.revision, clientKey: randomUUID() });
    expect(draft.statusCode, draft.body).toBe(200);
    const delivered = await f.call(mentor, path + '/submit', 'POST', {
      expectedRevision: draft.json().review.revision, clientKey: randomUUID(),
    });
    expect(delivered.statusCode, delivered.body).toBe(201);
    return async () => {
      const accepted = await f.call(customer, path + '/accept', 'POST', {
        expectedRevision: delivered.json().review.revision, clientKey: randomUUID(),
      });
      expect(accepted.statusCode, accepted.body).toBe(200);
    };
  }

  async function bought(customer: JourneyActor, mentor: JourneyActor) {
    const item = await orderFor(customer, mentor);
    await capture(customer, item);
    await (await deliver(customer, mentor, item))();
    return item;
  }

  async function read(actor: JourneyActor, item: Order) {
    const response = await f.call(actor, item.reputation);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<MarketplaceOrderReputationView>();
  }

  const rating = (customer: JourneyActor, item: Order, score: number, expectedRevision = 0, comment = publicComment, clientKey = randomUUID()) =>
    f.call(customer, item.reputation, 'PUT', { rating: score, comment, expectedRevision, clientKey });
  const reply = (mentor: JourneyActor, item: Order, expectedRevision: number, text = publicReply) =>
    f.call(mentor, item.reputation + '/reply', 'PUT', { reply: text, expectedRevision, clientKey: randomUUID() });
  const report = (actor: JourneyActor, item: Order, expectedRevision: number, clientKey = randomUUID()) =>
    f.call(actor, item.reputation + '/reports', 'POST', {
      expectedRevision, clientKey, category: 'privacy', description: 'O texto sintético precisa de verificação.',
    });
  const publicPage = (mentor: JourneyActor, page = 1, pageSize = 20, host = mentor.host) => f.app.inject({
    method: 'GET', url: `/api/marketplace/mentors/${mentor.userId}/reputation?page=${page}&pageSize=${pageSize}`, headers: { host },
  });

  async function queue(operator: JourneyActor, status = 'open') {
    const response = await f.call(operator, `${moderation}?status=${status}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<MarketplaceReputationReportsPage>().reports;
  }
  async function reviewReport(operator: JourneyActor, id: string) {
    const response = await f.call(operator, `${moderation}/${id}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<MarketplaceReputationModeration>();
  }

  it('requires a captured payment and explicit buyer acceptance, serializes replay and aggregates the current public revisions', async () => {
    const s = await f.setup();
    const a = await orderFor(s.customer, s.mentor), b = await orderFor(s.stranger, s.mentor, 'selection');
    const empty = await publicPage(s.mentor);
    expect(empty.statusCode, empty.body).toBe(200);
    expect(empty.json()).toMatchObject({ average: null, count: 0, reviews: [], hasMore: false });
    expect((await read(s.customer, a)).canReview).toBe(false);
    expect((await rating(s.customer, a, 5)).statusCode).toBe(409);
    await capture(s.customer, a);
    await expect(f.db.query(`INSERT INTO marketplace_reputations(org_id,order_id,client_id,mentor_id)
      VALUES($1,$2,$3,$4)`, [s.customer.orgId, a.order.id, s.customer.userId, s.mentor.userId])).rejects.toMatchObject({ code: '23514' });
    const accept = await deliver(s.customer, s.mentor, a);
    expect((await rating(s.customer, a, 5)).statusCode).toBe(409);
    await accept();
    expect((await read(s.customer, a)).canReview).toBe(true);
    expect((await rating(s.mentor, a, 5)).statusCode).toBe(403);
    expect((await rating(s.stranger, a, 5)).statusCode).toBe(404);
    const clientKey = randomUUID();
    const duplicates = await Promise.all([rating(s.customer, a, 5, 0, publicComment, clientKey),
      rating(s.customer, a, 5, 0, publicComment, clientKey)]);
    expect(duplicates.map(result => result.statusCode), duplicates.map(result => result.body).join('\n')).toEqual([200, 200]);
    expect(duplicates.map(result => result.json().replay).sort()).toEqual([false, true]);
    expect((await rating(s.customer, a, 1, 0, publicComment, clientKey)).statusCode).toBe(409);
    expect((await rating(s.customer, a, 1)).statusCode).toBe(409);
    await capture(s.stranger, b);
    await (await deliver(s.stranger, s.mentor, b))();
    expect((await rating(s.stranger, b, 2)).statusCode).toBe(200);
    const page1 = (await publicPage(s.mentor, 1, 1)).json<PublicMarketplaceReputation>();
    const page2 = (await publicPage(s.mentor, 2, 1)).json<PublicMarketplaceReputation>();
    expect(page1).toMatchObject({ average: 3.5, count: 2, hasMore: true });
    expect(page2).toMatchObject({ average: 3.5, count: 2, hasMore: false });
    expect([page1.reviews[0].rating, page2.reviews[0].rating].sort()).toEqual([2, 5]);
    const edit = await rating(s.customer, a, 1, 1, 'Comentário público revisado.');
    expect(edit.statusCode, edit.body).toBe(200);
    const aggregate = await publicPage(s.mentor);
    expect(aggregate.json()).toMatchObject({ average: 1.5, count: 2 });
    const payload = aggregate.json<PublicMarketplaceReputation>();
    expect(Object.keys(payload.reviews[0]).sort()).toEqual(['comment', 'id', 'rating', 'reply', 'serviceType']);
    for (const secret of [a.order.id, b.order.id, s.customer.userId, s.stranger.userId, 'DETALHES_RESERVADOS']) {
      expect(aggregate.body).not.toContain(secret);
    }
    const versions = await f.db.query('SELECT rating,side FROM marketplace_reputation_versions WHERE order_id=$1 ORDER BY revision', [a.order.id]);
    expect(versions.rows).toEqual([{ rating: 5, side: 'client' }, { rating: 1, side: 'client' }]);
  });

  it('moderates counterpart content with revision checks and retains the exact reported version', async () => {
    const s = await f.setup();
    const item = await bought(s.customer, s.mentor);
    expect((await rating(s.customer, item, 4)).statusCode).toBe(200);
    const response = await reply(s.mentor, item, 1);
    expect(response.statusCode, response.body).toBe(200);
    const key = randomUUID();
    expect((await report(s.customer, item, 2, key)).statusCode).toBe(201);
    expect((await report(s.customer, item, 2, key)).json().replay).toBe(true);
    expect((await report(s.customer, item, 3)).statusCode).toBe(409);
    expect((await publicPage(s.mentor)).json()).toMatchObject({ count: 1, reviews: [{ reply: publicReply }] });
    const [target] = (await queue(s.operator)).filter(item => item.side === 'client');
    const initial = await reviewReport(s.operator, target.id);
    expect(initial.reported).toMatchObject({ rating: 4, reply: publicReply, revision: 2 });
    const edit = await reply(s.mentor, item, 3, 'Resposta pública revisada.');
    expect(edit.statusCode, edit.body).toBe(200);
    const path = `${moderation}/${target.id}/decision`;
    const command = { expectedRevision: initial.expectedRevision, action: 'hide', reason: 'Moderação sintética de resposta.', clientKey: randomUUID() };
    expect((await f.call(s.customer, path, 'POST', command)).statusCode).toBe(403);
    expect((await f.call(s.operator, path, 'POST', command)).statusCode).toBe(409);
    const updated = await reviewReport(s.operator, target.id);
    expect(updated.reported.reply).toBe(publicReply);
    expect(updated.current.reply).toBe('Resposta pública revisada.');
    const fresh = { ...command, expectedRevision: updated.expectedRevision };
    const second = await f.actor('backoffice', ['operator']);
    const decisions = await Promise.all([f.call(s.operator, path, 'POST', fresh), f.call(second, path, 'POST', fresh)]);
    expect(decisions.map(result => result.statusCode).sort(), decisions.map(result => result.body).join('\n')).toEqual([200, 409]);
    const winner = decisions[0].statusCode === 200 ? s.operator : second;
    expect((await f.call(winner, path, 'POST', fresh)).json().replay).toBe(true);
    expect((await publicPage(s.mentor)).json()).toMatchObject({ count: 1, average: 4, reviews: [{ reply: null }] });
    expect((await read(s.customer, item)).review).toMatchObject({ reply: null, replyHidden: true });
    const closed = await reviewReport(s.operator, target.id);
    expect(closed).toMatchObject({ allowedActions: ['restore'], decisions: [{ action: 'hide' }] });
    const restore = await f.call(s.operator, path, 'POST', {
      ...command, action: 'restore', expectedRevision: closed.expectedRevision, clientKey: randomUUID(),
    });
    expect(restore.statusCode, restore.body).toBe(200);
    expect((await publicPage(s.mentor)).json()).toMatchObject({ count: 1, average: 4, reviews: [{ reply: 'Resposta pública revisada.' }] });
    const current = (await read(s.mentor, item)).review!;
    expect((await report(s.mentor, item, current.revision)).statusCode).toBe(201);
    const [againstReview] = (await queue(s.operator)).filter(item => item.side === 'mentor');
    const detail = await reviewReport(s.operator, againstReview.id);
    const hide = await f.call(s.operator, `${moderation}/${againstReview.id}/decision`, 'POST', {
      ...command, expectedRevision: detail.expectedRevision, clientKey: randomUUID(),
    });
    expect(hide.statusCode, hide.body).toBe(200);
    const hidden = (await read(s.customer, item)).review!;
    expect((await rating(s.customer, item, 5, hidden.revision, 'Edição após moderação.')).statusCode).toBe(200);
    expect((await publicPage(s.mentor)).json()).toMatchObject({ count: 0, average: null, reviews: [] });
    expect((await read(s.mentor, item)).review).toMatchObject({ hidden: true, rating: null, comment: null });
    const audit = (await f.db.query(`SELECT actor_user_id,action FROM marketplace_reputation_commands WHERE order_id=$1
      AND action IN('hide','restore') ORDER BY review_revision`, [item.order.id])).rows;
    expect(audit).toEqual([{ actor_user_id: winner.userId, action: 'hide' }, { actor_user_id: s.operator.userId, action: 'restore' },
      { actor_user_id: s.operator.userId, action: 'hide' }]);
  });

  it('respects current public profile and host, the 365-day cut and erasure of every retained text version', async () => {
    const s = await f.setup();
    const item = await bought(s.customer, s.mentor);
    expect((await rating(s.customer, item, 5)).statusCode).toBe(200);
    expect((await reply(s.mentor, item, 1)).statusCode).toBe(200);
    expect((await report(s.customer, item, 2)).statusCode).toBe(201);
    const [target] = await queue(s.operator);
    const detail = await reviewReport(s.operator, target.id);
    const kept = await f.call(s.operator, `${moderation}/${target.id}/decision`, 'POST', {
      action: 'keep', expectedRevision: detail.expectedRevision, clientKey: randomUUID(), reason: 'Justificativa privada de retenção.',
    });
    expect(kept.statusCode, kept.body).toBe(200);
    const partner = await f.tenant('partner');
    expect((await publicPage(s.mentor, 1, 20, partner.host)).statusCode).toBe(404);
    const curation = `/api/backoffice/marketplace/curation/profile/${s.mentor.userId}`;
    const hide = await f.call(s.operator, curation, 'POST', {
      action: 'hide', expectedRevision: 0, expectedPublicationVersion: 1, reasonCode: 'temporary_review', clientKey: randomUUID(),
    });
    expect(hide.statusCode, hide.body).toBe(201);
    expect((await publicPage(s.mentor)).statusCode).toBe(404);
    const restore = await f.call(s.operator, curation, 'POST', {
      action: 'restore', expectedRevision: 1, expectedPublicationVersion: 1, reasonCode: 'review_completed', clientKey: randomUUID(),
    });
    expect(restore.statusCode, restore.body).toBe(201);
    expect((await publicPage(s.mentor)).json()).toMatchObject({ count: 1, average: 5 });
    const { rows: [expiry] } = await f.db.query<{ content_expires_at: Date }>(
      'SELECT content_expires_at FROM marketplace_orders WHERE id=$1', [item.order.id]);
    fixed = expiry.content_expires_at.getTime();
    expect((await publicPage(s.mentor)).json()).toMatchObject({ count: 0, average: null, reviews: [] });
    expect(await read(s.customer, item)).toMatchObject({ review: null, canReview: false });
    expect((await f.call(s.operator, `${moderation}/${target.id}`)).statusCode).toBe(404);
    fixed = null;
    expect((await f.decide(s.operator, s.mentor, 'suspend')).statusCode).toBe(200);
    expect((await publicPage(s.mentor)).statusCode).toBe(404);
    expect((await read(s.mentor, item)).canReply).toBe(false);
    expect((await f.decide(s.operator, s.mentor, 'reopen')).statusCode).toBe(200);
    expect((await f.submit(s.mentor)).statusCode).toBe(200);
    expect((await f.decide(s.operator, s.mentor, 'approve')).statusCode).toBe(200);
    const scoped = { orgId: s.customer.orgId, userId: s.customer.userId };
    const preview = await privacyPlan(f.db, f.storage, scoped);
    await applyPrivacy(f.db, f.storage, scoped, preview.fingerprint);
    expect((await publicPage(s.mentor)).json()).toMatchObject({ count: 0, average: null, reviews: [] });
    expect((await f.call(s.operator, `${moderation}/${target.id}`)).statusCode).toBe(404);
    expect((await f.db.query(`SELECT rating,comment,reply FROM marketplace_reputation_versions
      WHERE order_id=$1 ORDER BY revision`, [item.order.id])).rows).toEqual(Array(2).fill({ rating: null, comment: null, reply: null }));
    expect((await f.db.query('SELECT description FROM marketplace_reputation_reports WHERE order_id=$1', [item.order.id])).rows)
      .toEqual([{ description: null }]);
    expect((await f.db.query(`SELECT action,decision_reason,fingerprint FROM marketplace_reputation_commands
      WHERE order_id=$1 AND action='keep'`, [item.order.id])).rows).toEqual([{ action: 'keep', decision_reason: null, fingerprint: null }]);
  });

  it('keeps accepted orders eligible after a financial dispute and never treats a payout decision as acceptance', async () => {
    const s = await f.setup();
    const accepted = await bought(s.customer, s.mentor);
    const unaccepted = await orderFor(s.customer, s.mentor);
    await capture(s.customer, unaccepted);
    await deliver(s.customer, s.mentor, unaccepted);

    async function decide(order: Order, actuallyAccepted: boolean) {
      const endpoint = order.path + '/cases';
      const listing = await f.call(s.customer, endpoint);
      const opened = await f.call(s.customer, endpoint, 'POST', {
        reason: 'quality_disputed', narrative: 'Contestação financeira sintética para verificar a elegibilidade.',
        expectedOrderRevision: listing.json().orderRevision, clientKey: randomUUID(),
      });
      expect(opened.statusCode, opened.body).toBe(201);
      const { id, revision } = opened.json().case;
      const action = actuallyAccepted ? { action: 'refund', grossCents: 1000, releasePayout: false } :
        { action: 'close_without_refund', releasePayout: true };
      const settled = await f.call(s.operator, `/api/backoffice/marketplace/cases/${id}/decision`, 'POST', {
        ...action, expectedRevision: revision, clientKey: randomUUID(), reasonCode: 'service_records', reason: 'Decisão financeira sintética.',
      });
      expect(settled.statusCode, settled.body).toBe(200);
    }

    await decide(accepted, true);
    await decide(unaccepted, false);
    const proofs = await f.db.query('SELECT order_id,kind FROM marketplace_payout_authorizations WHERE order_id=ANY($1::uuid[]) ORDER BY kind',
      [[accepted.order.id, unaccepted.order.id]]);
    expect(proofs.rows).toEqual([{ order_id: accepted.order.id, kind: 'acceptance' }, { order_id: unaccepted.order.id, kind: 'decision' }]);
    expect((await rating(s.customer, accepted, 3)).statusCode).toBe(200);
    expect((await rating(s.customer, unaccepted, 3)).statusCode).toBe(409);
    expect((await publicPage(s.mentor)).json()).toMatchObject({ count: 1, average: 3 });
  });
});
