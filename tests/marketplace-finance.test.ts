import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MarketplaceFailedPayoutPage, MarketplaceMentorFinancePage, MarketplacePayoutRetryResult } from '../server/marketplace-finance-contract.js';
import { newHumanReviewDraft, type HumanReviewView } from '../server/marketplace-human-review-contract.js';
import type { MaterialPreview } from '../server/marketplace-material-contract.js';
import type { MarketplaceOrder } from '../server/marketplace-order-contract.js';
import { orderMoney, type MarketplaceOrderRow } from '../server/marketplace-order-scope.js';
import { readMarketplaceRefundBalanceTx, settleMarketplaceCaseRefundTx, settleMarketplacePayment } from '../server/marketplace-payments.js';
import { runMarketplacePayoutJob } from '../server/marketplace-payout-worker.js';
import { authorizeMarketplacePayoutByDecisionTx, retryMarketplacePayoutTx } from '../server/marketplace-payouts.js';
import { reconcileMarketplaceServiceCases } from '../server/marketplace-service-case-reconciliation.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import type { OfferPreview, OwnOffer } from '../server/mentor-offers.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { createMarketplaceOrderFixture, orders } from './marketplace-order-fixture.js';
import { completeOffer } from './mentor-offer-fixture.js';

const financePath = '/api/marketplace/me/finance';
const payoutOperatorPath = '/api/backoffice/marketplace/payouts';
type OrderKey = Pick<MarketplaceOrderRow, 'id' | 'org_id'>;

describe('AV15 simulated marketplace finance', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  let offsetMs = 0;
  beforeEach(async () => {
    offsetMs = 0;
    f = await createMarketplaceOrderFixture(undefined, { offsetMs: () => offsetMs });
  });
  afterEach(async () => { await f?.close(); });

  async function setup(priceCents = 10000) {
    const parties = await f.setup();
    const created = await f.call(parties.mentor, '/api/marketplace/me/offers', 'POST', {
      clientKey: randomUUID(), draft: { ...completeOffer('human_review'), priceCents },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { offer } = created.json<{ offer: OwnOffer }>();
    const path = '/api/marketplace/me/offers/' + offer.id;
    const preview = (await f.call(parties.mentor, path + '/preview')).json<OfferPreview>();
    expect((await f.call(parties.mentor, path + '/publish', 'POST', {
      expectedRevision: offer.revision, policyVersion: preview.policyVersion,
    })).statusCode).toBe(200);
    const source = { kind: 'offer' as const, offerId: offer.id, offerVersion: 1 };
    const { order } = await f.create(parties.customer, source);
    const paid = await f.call(parties.customer, orders + '/' + order.id + '/simulate-payment', 'POST', { eventId: randomUUID() });
    expect(paid.statusCode, paid.body).toBe(200);
    expect(paid.json<{ order: MarketplaceOrder }>().order.paymentStatus).toBe('approved');
    return { ...parties, order: { org_id: parties.customer.orgId, id: order.id } };
  }

  async function locked<T>(order: OrderKey, run: (db: PoolClient, row: MarketplaceOrderRow) => Promise<T>) {
    return f.db.transaction(async db => {
      const { rows: [row] } = await db.query<MarketplaceOrderRow>(
        'SELECT * FROM marketplace_orders WHERE (org_id,id)=($1,$2) FOR UPDATE', [order.org_id, order.id]);
      return run(db, row);
    });
  }

  async function openCase(order: OrderKey) {
    return locked(order, async db => {
      const { rows: [{ id }] } = await db.query<{ id: string }>(
        "SELECT marketplace_observe_service_case($1,$2,'quality_disputed',$3,'client',clock_timestamp()) AS id",
        [order.org_id, order.id, randomUUID()]);
      return id;
    });
  }

  async function decide(order: OrderKey, caseId: string, operator: JourneyActor, releasePayout: boolean,
    amount?: number | 'remaining', decisionId = randomUUID()) {
    return locked(order, async (db, row) => {
      const actor = { orgId: operator.orgId, userId: operator.userId };
      const { remainingGrossCents } = await readMarketplaceRefundBalanceTx(db, row);
      const settled = amount === undefined ? null : await settleMarketplaceCaseRefundTx(db, row, {
        caseId, decisionId, actor, grossCents: amount,
      });
      await db.query(`UPDATE marketplace_service_cases SET status='resolved',revision=revision+1,resolved_at=clock_timestamp()
        WHERE (org_id,order_id,id)=($1,$2,$3)`, [row.org_id, row.id, caseId]);
      await db.query(`INSERT INTO marketplace_service_case_decisions
        (id,org_id,order_id,case_id,action,release_payout,policy_version,requested_gross_cents,refund_remaining,balance_before_cents,
          actor_org_id,actor_user_id,decided_at)
        VALUES($1,$2,$3,$4,$5,$6,'simulated-test-v1',$7,$8,$9,$10,$11,clock_timestamp())`, [
        decisionId, row.org_id, row.id, caseId, settled ? 'refund' : 'close_without_refund', releasePayout,
        typeof amount === 'number' ? amount : null, amount === 'remaining', remainingGrossCents, actor.orgId, actor.userId,
      ]);
      if (releasePayout) await authorizeMarketplacePayoutByDecisionTx(db, row, { caseId, decisionId });
      return settled;
    });
  }

  async function finance(actor: JourneyActor, search = '') {
    const response = await f.call(actor, financePath + search);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<MarketplaceMentorFinancePage>();
  }

  async function payoutJob(order: OrderKey) {
    return (await f.db.query<{ state: string; attempts: number; lease_token: string | null }>(
      'SELECT state,attempts,lease_token FROM marketplace_payout_jobs WHERE (org_id,order_id)=($1,$2)', [order.org_id, order.id])).rows[0];
  }

  async function finishHumanReview(order: OrderKey, customer: JourneyActor, mentor: JourneyActor, beforeAccept?: () => Promise<void>) {
    const media = await f.recording(customer);
    const materials = orders + '/' + order.id + '/materials';
    const share = { resource: { kind: 'recording', recordingId: media.id }, expectedMaterialsRevision: 0 };
    const preview = (await f.call(customer, materials + '/preview', 'POST', share)).json<MaterialPreview>();
    expect(preview.available).toBe(true);
    const granted = await f.call(customer, materials + '/grants', 'POST', {
      ...share, previewFingerprint: preview.previewFingerprint, noticeVersion: preview.noticeVersion,
      clientKey: randomUUID(), consentConfirmed: true,
    });
    expect(granted.statusCode, granted.body).toBe(201);
    const path = orders + '/' + order.id + '/human-review';
    const started = await f.call(mentor, path + '/start', 'POST', {
      grantId: granted.json().materials.grants[0].id, expectedRevision: 0, clientKey: randomUUID(),
    });
    expect(started.statusCode, started.body).toBe(201);
    const { review } = started.json<{ review: HumanReviewView }>();
    const document = newHumanReviewDraft(review.context!);
    document.summary = 'Avaliação sintética de apresentação.';
    document.strengths = ['A ideia inicial ficou clara.'];
    document.practicePlan = ['Ensaiar a primeira pausa.'];
    for (const item of document.observations) {
      item.level = review.context!.criteria.find(criterion => criterion.id === item.criterionId)!.observable ? 3 : null;
      item.rationale = 'Critério observado no material sintético.';
      item.recommendation = 'Experimente uma pausa curta.';
    }
    const draft = await f.call(mentor, path + '/draft', 'PUT', { document, expectedRevision: review.revision, clientKey: randomUUID() });
    expect(draft.statusCode, draft.body).toBe(200);
    const delivered = await f.call(mentor, path + '/submit', 'POST', {
      expectedRevision: draft.json().review.revision, clientKey: randomUUID(),
    });
    expect(delivered.statusCode, delivered.body).toBe(201);
    await beforeAccept?.();
    const accepted = await f.call(customer, path + '/accept', 'POST', {
      expectedRevision: delivered.json().review.revision, clientKey: randomUUID(),
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
  }

  async function suspendAndApprove(operator: JourneyActor, mentor: JourneyActor) {
    expect((await f.decide(operator, mentor, 'suspend')).statusCode).toBe(200);
    expect((await f.decide(operator, mentor, 'reopen')).statusCode).toBe(200);
    expect((await f.submit(mentor)).statusCode).toBe(200);
    expect((await f.decide(operator, mentor, 'approve')).statusCode).toBe(200);
  }

  it('allocates cumulative cents, rejects over-refund and keeps an immutable decision receipt on replay', async () => {
    const { order, operator } = await setup(11);
    const firstCase = await openCase(order);
    const decisionId = randomUUID();
    const first = await decide(order, firstCase, operator, false, 5, decisionId);
    expect(first).toMatchObject({ replay: false, payment: { status: 'approved' },
      refund: { grossCents: 5, commissionCents: 0, mentorCents: 5, remainingGrossCents: 6 } });
    const second = await decide(order, await openCase(order), operator, false, 1);
    expect(second).toMatchObject({ refund: { grossCents: 1, commissionCents: 1, mentorCents: 0, remainingGrossCents: 5 } });
    const actor = { orgId: operator.orgId, userId: operator.userId };
    const replay = await locked(order, db => settleMarketplaceCaseRefundTx(db, order,
      { caseId: firstCase, decisionId, actor, grossCents: 5 }));
    expect(replay).toMatchObject({ replay: true, refund: first!.refund });
    await expect(locked(order, db => settleMarketplaceCaseRefundTx(db, order,
      { caseId: firstCase, decisionId, actor, grossCents: 4 }))).rejects.toMatchObject({ statusCode: 409 });
    await expect(decide(order, await openCase(order), operator, false, 6)).rejects.toMatchObject({ statusCode: 409 });
    const final = await locked(order, async (db, row) => settleMarketplacePayment(db, {
      orgId: row.org_id, orderId: row.id, action: 'cancel_order', eventId: randomUUID(), actor,
      orderStatus: row.status, money: orderMoney(row),
    }, async () => false));
    expect(final).toMatchObject({ effect: 'reverse', payment: { status: 'refunded' } });
    const { rows } = await f.db.query(`SELECT m.kind,m.gross_delta_cents AS gross,m.commission_delta_cents AS commission,
      m.mentor_delta_cents AS mentor FROM marketplace_money_entries m WHERE order_id=$1 ORDER BY created_at,id`, [order.id]);
    expect(rows).toEqual([
      { kind: 'capture', gross: 11, commission: 1, mentor: 10 },
      { kind: 'partial_refund', gross: -5, commission: 0, mentor: -5 },
      { kind: 'partial_refund', gross: -1, commission: -1, mentor: 0 },
      { kind: 'full_refund', gross: -5, commission: 0, mentor: -5 },
    ]);
  });

  it('holds open and withholding decisions, recovers a lease once, and posts only excess payout as compensation', async () => {
    const { order, operator, mentor, customer, person } = await setup();
    const unrelatedMentor = await person(['mentor']);
    expect(await runMarketplacePayoutJob(f.db)).toBe(false);
    expect((await finance(mentor)).totals).toMatchObject({ mentorNetCents: 9000, awaitingPayoutCents: 9000 });
    expect((await finance(unrelatedMentor)).entries).toEqual([]);
    expect((await f.call(customer, financePath)).statusCode).toBe(403);

    await decide(order, await openCase(order), operator, true);
    const pending = await openCase(order);
    expect(await runMarketplacePayoutJob(f.db)).toBe(true);
    expect(await payoutJob(order)).toMatchObject({ state: 'held', attempts: 0 });
    expect((await finance(mentor)).totals).toMatchObject({ awaitingPayoutCents: 0, retainedPayoutCents: 9000 });
    await decide(order, pending, operator, false);
    const later = new Date(Date.now() + 61_000);
    expect(await runMarketplacePayoutJob(f.db, { clock: async () => later })).toBe(true);
    expect(await payoutJob(order)).toMatchObject({ state: 'held', attempts: 0 });
    expect((await finance(mentor)).totals.settledPayoutCents).toBe(0);
    await decide(order, await openCase(order), operator, true, 2500);
    await f.db.query(`UPDATE marketplace_payout_jobs SET state='leased',attempts=2,lease_token=$2,
      lease_until=clock_timestamp()-interval '1 second',available_at=clock_timestamp()-interval '1 second' WHERE order_id=$1`,
    [order.id, randomUUID()]);
    expect(await runMarketplacePayoutJob(f.db, { payoutsEnabled: false })).toBe(false);
    await Promise.all([runMarketplacePayoutJob(f.db), runMarketplacePayoutJob(f.db)]);
    expect(await payoutJob(order)).toEqual({ state: 'settled', attempts: 3, lease_token: null });
    expect((await finance(mentor)).totals).toMatchObject({
      capturedGrossCents: 10000, refundedGrossCents: 2500, commissionCents: 750, mentorNetCents: 6750,
      settledPayoutCents: 6750, awaitingPayoutCents: 0, retainedPayoutCents: 0, compensationCents: 0,
    });

    const adjustment = await decide(order, await openCase(order), operator, false, 1000);
    expect(adjustment).toMatchObject({ refund: { grossCents: 1000, commissionCents: 100, mentorCents: 900 } });
    const page = await finance(mentor, '?pageSize=2');
    expect(page).toMatchObject({ simulated: true, page: 1, pageSize: 2, hasMore: true,
      entries: [{ kind: 'payout_compensation', payoutDeltaCents: -900 }, { kind: 'partial_refund', grossDeltaCents: -1000 }] });
    expect(page.totals).toMatchObject({ mentorNetCents: 5850, settledPayoutCents: 6750, compensationCents: 900 });
    const full = await decide(order, await openCase(order), operator, false, 'remaining');
    expect(full).toMatchObject({ payment: { status: 'refunded' }, refund: { remainingGrossCents: 0 } });
    expect((await finance(mentor)).totals).toMatchObject({
      refundedGrossCents: 10000, commissionCents: 0, mentorNetCents: 0,
      settledPayoutCents: 6750, compensationCents: 6750, awaitingPayoutCents: 0, retainedPayoutCents: 0,
    });
  });

  it('retains an authorized payout when the current mentor application is suspended', async () => {
    const { order, operator, mentor } = await setup();
    await decide(order, await openCase(order), operator, true);
    const suspended = await f.decide(operator, mentor, 'suspend');
    expect(suspended.statusCode, suspended.body).toBe(200);
    expect(await runMarketplacePayoutJob(f.db)).toBe(true);
    expect(await payoutJob(order)).toMatchObject({ state: 'held' });
    expect((await finance(mentor)).totals).toMatchObject({ retainedPayoutCents: 9000, settledPayoutCents: 0 });
  });

  it.each(['reconciled suspension', 'later explicit decision'] as const)(
    'holds a pre-acceptance suspension across reapproval until a %s', async mode => {
      const { order, operator, mentor, customer } = await setup();
      await finishHumanReview(order, customer, mentor, () => suspendAndApprove(operator, mentor));
      expect((await f.db.query('SELECT 1 FROM marketplace_service_cases WHERE order_id=$1', [order.id])).rowCount).toBe(0);
      expect((await finance(mentor)).totals).toMatchObject({ retainedPayoutCents: 9000, awaitingPayoutCents: 0 });
      expect(await runMarketplacePayoutJob(f.db)).toBe(true);
      expect(await payoutJob(order)).toMatchObject({ state: 'held', attempts: 0 });

      let caseId: string;
      if (mode === 'reconciled suspension') {
        expect(await reconcileMarketplaceServiceCases(f.db)).toMatchObject({ observed: 1 });
        const { rows: [fact] } = await f.db.query<{ case_id: string; source_key: string }>(`
          SELECT case_id,source_key FROM marketplace_service_case_facts WHERE order_id=$1 AND reason='mentor_suspended'`, [order.id]);
        caseId = fact.case_id;
        expect(fact.source_key).toMatch(/^suspended:/u);
      } else caseId = await openCase(order);
      const { rows: [current] } = await f.db.query<{ revision: number }>(
        'SELECT revision FROM marketplace_service_cases WHERE id=$1', [caseId]);
      const decision = await f.call(operator, '/api/backoffice/marketplace/cases/' + caseId + '/decision', 'POST', {
        expectedRevision: current.revision, clientKey: randomUUID(), action: 'close_without_refund', releasePayout: true,
        reasonCode: 'service_records', reason: 'Decisão sintética autoriza repasse após conferir o atendimento.',
      });
      expect(decision.statusCode, decision.body).toBe(200);
      expect(await runMarketplacePayoutJob(f.db)).toBe(true);
      expect(await payoutJob(order)).toMatchObject({ state: 'settled' });
      expect((await finance(mentor)).totals).toMatchObject({ retainedPayoutCents: 0, settledPayoutCents: 9000 });
    },
  );

  it('does not retain a completed service for a suspension that happened after acceptance and ended', async () => {
    const { order, operator, mentor, customer } = await setup();
    await finishHumanReview(order, customer, mentor);
    await suspendAndApprove(operator, mentor);
    expect(await reconcileMarketplaceServiceCases(f.db)).toMatchObject({ observed: 0 });
    expect((await finance(mentor)).totals).toMatchObject({ retainedPayoutCents: 0, awaitingPayoutCents: 9000 });
    expect(await runMarketplacePayoutJob(f.db)).toBe(true);
    expect(await payoutJob(order)).toMatchObject({ state: 'settled' });
  });

  it.each(['erased customer', 'expired content'] as const)(
    'keeps the pre-acceptance suspension after %s and opens only a minimal case', async unavailable => {
      const { order, operator, mentor, customer } = await setup();
      await finishHumanReview(order, customer, mentor, () => suspendAndApprove(operator, mentor));
      if (unavailable === 'erased customer') {
        const scope = { orgId: customer.orgId, userId: customer.userId };
        const preview = await privacyPlan(f.db, f.storage, scope);
        await applyPrivacy(f.db, f.storage, scope, preview.fingerprint);
        expect((await f.db.query('SELECT 1 FROM marketplace_human_reviews WHERE order_id=$1', [order.id])).rowCount).toBe(0);
      } else {
        const { rows: [terms] } = await f.db.query<{ content_expires_at: Date }>(
          'SELECT content_expires_at FROM marketplace_orders WHERE id=$1', [order.id]);
        offsetMs = terms.content_expires_at.getTime() - Date.now() + 1000;
      }
      expect((await f.db.query('SELECT 1 FROM marketplace_service_cases WHERE order_id=$1', [order.id])).rowCount).toBe(0);
      expect((await finance(mentor)).totals).toMatchObject({ retainedPayoutCents: 9000, settledPayoutCents: 0 });
      const clock = f.app.marketplaceCalendarClock;
      expect(await runMarketplacePayoutJob(f.db, { clock })).toBe(true);
      expect(await payoutJob(order)).toMatchObject({ state: 'held' });
      expect(await reconcileMarketplaceServiceCases(f.db, { clock })).toMatchObject({ observed: 1 });
      expect(await reconcileMarketplaceServiceCases(f.db, { clock })).toMatchObject({ observed: 0 });
      const { rows: [serviceCase] } = await f.db.query<{ id: string }>(
        "SELECT id FROM marketplace_service_cases WHERE order_id=$1 AND reason='mentor_suspended' AND status='open'", [order.id]);
      expect((await f.db.query(`SELECT reason,source_key,meeting_number,booking_id
        FROM marketplace_service_case_facts WHERE case_id=$1`, [serviceCase.id])).rows).toEqual([{
        reason: 'mentor_suspended', source_key: expect.stringMatching(/^suspended:/u), meeting_number: null, booking_id: null,
      }]);
      const path = '/api/backoffice/marketplace/cases/' + serviceCase.id;
      const detail = await f.call(operator, path);
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json()).toMatchObject({ evidence: null, narratives: [], facts: [], canWriteNarrative: false });
      const decided = await f.call(operator, path + '/decision', 'POST', {
        action: 'close_without_refund', releasePayout: true, reasonCode: 'retained_receipt',
        clientKey: randomUUID(), expectedRevision: detail.json().case.revision,
      });
      expect(decided.statusCode, decided.body).toBe(200);
      expect(decided.json()).toMatchObject({ decision: { reasonCode: 'retained_receipt' }, evidence: null, narratives: [] });
      expect(await runMarketplacePayoutJob(f.db, { clock })).toBe(true);
      expect((await finance(mentor)).totals).toMatchObject({ retainedPayoutCents: 0, settledPayoutCents: 9000 });
    },
  );

  it('bounds failures per payout cycle, then authorizes one auditable requeue and one settlement', async () => {
    const { order, operator, mentor, customer } = await setup();
    await decide(order, await openCase(order), operator, true);
    await f.db.query(`CREATE FUNCTION fail_simulated_payout() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic transaction failure'; END;
      $$;
      CREATE TRIGGER fail_simulated_payout BEFORE INSERT ON marketplace_payout_entries
        FOR EACH ROW EXECUTE FUNCTION fail_simulated_payout()`);
    const start = Date.now() + 1000;
    for (const elapsed of [0, 1100, 3300, 7700]) {
      expect(await runMarketplacePayoutJob(f.db, { clock: async () => new Date(start + elapsed) })).toBe(true);
    }
    expect(await payoutJob(order)).toEqual({ state: 'failed', attempts: 4, lease_token: null });
    expect(await runMarketplacePayoutJob(f.db, { clock: async () => new Date(start + 90_000) })).toBe(false);
    expect((await f.db.query('SELECT 1 FROM marketplace_payout_entries WHERE order_id=$1', [order.id])).rowCount).toBe(0);
    expect((await finance(mentor)).totals).toMatchObject({ failedPayoutCents: 9000, awaitingPayoutCents: 0, retainedPayoutCents: 0 });

    const failedPath = payoutOperatorPath + '/failed?page=1&pageSize=1';
    expect((await f.call(customer, failedPath)).statusCode).toBe(403);
    const failed = await f.call(operator, failedPath);
    expect(failed.statusCode, failed.body).toBe(200);
    expect(failed.json<MarketplaceFailedPayoutPage>()).toEqual({ page: 1, pageSize: 1, hasMore: false, jobs: [{
      orderId: order.id, serviceType: 'human_review', attempts: 4, generation: 1, failedAt: new Date(start + 7700).toISOString(),
    }] });

    const retryPath = payoutOperatorPath + '/' + order.id + '/retry';
    const input = { expectedGeneration: 1, clientKey: randomUUID() };
    expect((await f.call(customer, retryPath, 'POST', input)).statusCode).toBe(403);
    await expect(locked(order, db => retryMarketplacePayoutTx(db, order, {
      ...input, actorOrgId: operator.orgId, actorId: operator.userId,
    }, false))).rejects.toMatchObject({ statusCode: 409 });
    const replayed = await Promise.all([f.call(operator, retryPath, 'POST', input), f.call(operator, retryPath, 'POST', input)]);
    expect(replayed.map(response => response.statusCode)).toEqual([200, 200]);
    expect(replayed.map(response => response.json<MarketplacePayoutRetryResult>().replay).sort()).toEqual([false, true]);
    expect((await f.call(operator, retryPath, 'POST', { ...input, expectedGeneration: 2 })).statusCode).toBe(409);
    expect((await f.call(operator, retryPath, 'POST', { ...input, clientKey: randomUUID() })).statusCode).toBe(409);
    expect((await f.db.query(`SELECT actor_user_id,previous_generation,generation FROM marketplace_payout_retries WHERE order_id=$1`,
      [order.id])).rows).toEqual([{ actor_user_id: operator.userId, previous_generation: 1, generation: 2 }]);
    expect((await finance(mentor)).totals).toMatchObject({ failedPayoutCents: 0, awaitingPayoutCents: 9000 });

    await f.db.query('DROP TRIGGER fail_simulated_payout ON marketplace_payout_entries');
    await Promise.all([runMarketplacePayoutJob(f.db), runMarketplacePayoutJob(f.db)]);
    expect(await payoutJob(order)).toEqual({ state: 'settled', attempts: 1, lease_token: null });
    expect((await f.call(operator, retryPath, 'POST', input)).json<MarketplacePayoutRetryResult>())
      .toEqual({ orderId: order.id, generation: 2, replay: true });
    expect((await f.db.query('SELECT kind,payout_delta_cents FROM marketplace_payout_entries WHERE order_id=$1', [order.id])).rows)
      .toEqual([{ kind: 'settlement', payout_delta_cents: 9000 }]);
  });
});
