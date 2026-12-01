import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newHumanReviewDraft, type HumanReviewView } from '../server/marketplace-human-review-contract.js';
import type { MarketplaceMaterialsView, MaterialPreview } from '../server/marketplace-material-contract.js';
import type { MarketplaceService } from '../server/marketplace-access.js';
import type { MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { MarketplaceProgramMeetingView } from '../server/marketplace-program-meetings-contract.js';
import type { PrivateLessonView } from '../server/marketplace-private-lesson-contract.js';
import type {
  MarketplaceServiceCaseDecisionInput, MarketplaceServiceCaseDetail, MarketplaceServiceCasesPage,
} from '../server/marketplace-service-case-contract.js';
import { reconcileMarketplaceServiceCases } from '../server/marketplace-service-case-reconciliation.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { createMarketplaceOrderFixture, orders } from './marketplace-order-fixture.js';

const hour = 3_600_000;
const backoffice = '/api/backoffice/marketplace/cases';
const cases = (orderId: string) => `${orders}/${orderId}/cases`;

describe('AV15 casos de serviço e decisões', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  let fixed: number | null = null;
  beforeAll(async () => {
    f = await createMarketplaceOrderFixture({
      services: ['human_review', 'private_lesson', 'development_mentoring'],
      requirePrivateLessonBooking: true, requireDevelopmentMentoringBooking: true,
    }, { offsetMs: dbNow => fixed === null ? 0 : fixed - dbNow.getTime() });
  });
  beforeEach(() => { fixed = null; });
  afterAll(async () => { await f?.close(); });

  async function setup(service: MarketplaceService) {
    const people = await f.setup(), { customer, mentor } = people;
    const offer = await f.offer(mentor, service), source = { kind: 'offer' as const, offerId: offer.id, offerVersion: 1 };
    let startsAt: string | undefined;
    if (service !== 'human_review') {
      const calendar = await f.call(mentor, '/api/marketplace/me/calendar', 'PUT', {
        expectedRevision: 0, timeZone: 'UTC', exceptions: [], minNoticeMinutes: 0, bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
        weekly: Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, startMinute: 0, endMinute: 1440 })),
      });
      expect(calendar.statusCode, calendar.body).toBe(200);
      const dbNow = (await f.db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
      dbNow.setUTCDate(dbNow.getUTCDate() + 2);
      dbNow.setUTCHours(10, 0, 0, 0);
      startsAt = dbNow.toISOString();
    }
    const { order } = await f.create(customer, source, startsAt);
    const orderPath = `${orders}/${order.id}`;
    const paid = await f.call(customer, orderPath + '/simulate-payment', 'POST', { eventId: randomUUID() });
    expect(paid.statusCode, paid.body).toBe(200);
    expect(paid.json().order.paymentStatus).toBe('approved');
    return { ...people, orderPath, order: paid.json<{ order: MarketplaceOrder }>().order };
  }

  async function reviewStarted() {
    const item = await setup('human_review');
    const recording = await f.recording(item.customer), resource = { kind: 'recording', recordingId: recording.id };
    const materials = item.orderPath + '/materials';
    const pre = await f.call(item.customer, materials + '/preview', 'POST', { resource, expectedMaterialsRevision: 0 });
    expect(pre.statusCode, pre.body).toBe(200);
    const preview = pre.json<MaterialPreview>();
    const grant = await f.call(item.customer, materials + '/grants', 'POST', { resource, expectedMaterialsRevision: 0,
      previewFingerprint: preview.previewFingerprint, noticeVersion: preview.noticeVersion,
      consentConfirmed: true, clientKey: randomUUID() });
    expect(grant.statusCode, grant.body).toBe(201);
    const grantId = grant.json<{ materials: MarketplaceMaterialsView }>().materials.grants[0].id;
    const started = await f.call(item.mentor, item.orderPath + '/human-review/start', 'POST', { grantId, expectedRevision: 0, clientKey: randomUUID() });
    expect(started.statusCode, started.body).toBe(201);
    return { ...item, materials, recording, grantId, review: started.json<{ review: HumanReviewView }>().review };
  }

  async function list(actor: JourneyActor, orderId: string) {
    const result = await f.call(actor, cases(orderId));
    expect(result.statusCode, result.body).toBe(200);
    return result.json<MarketplaceServiceCasesPage>();
  }

  async function detail(actor: JourneyActor, destination: string) {
    const result = await f.call(actor, destination);
    expect(result.statusCode, result.body).toBe(200);
    return result.json<MarketplaceServiceCaseDetail>();
  }

  const decide = (operator: JourneyActor, caseId: string, input: MarketplaceServiceCaseDecisionInput) =>
    f.call(operator, `${backoffice}/${caseId}/decision`, 'POST', input);

  it('abre um caso direto com CAS e replay e mantém a devolução no fluxo da decisão', async () => {
    const s = await setup('human_review'), endpoint = cases(s.order.id);
    const options = await list(s.customer, s.order.id);
    expect(options).toMatchObject({ canOpen: true, allowedReasons: ['cancellation_requested'], cases: [] });
    const input = { expectedOrderRevision: options.orderRevision, reason: 'cancellation_requested',
      clientKey: randomUUID(), narrative: 'Pedido reservado de encaminhamento.' };
    expect((await f.call(s.customer, endpoint, 'POST', { ...input, expectedOrderRevision: options.orderRevision + 1 })).statusCode).toBe(409);
    const opened = await Promise.all([s.customer, s.mentor].map(actor => f.call(actor, endpoint, 'POST', input)));
    expect(opened.map(result => result.statusCode).sort(), opened.map(result => result.body).join('\n')).toEqual([201, 409]);
    const winner = opened[0].statusCode === 201 ? s.customer : s.mentor;
    const view = opened.find(result => result.statusCode === 201)!.json<MarketplaceServiceCaseDetail>();
    const retry = await f.call(winner, endpoint, 'POST', input);
    expect(retry.json()).toMatchObject({ replay: true, case: { id: view.case.id, status: 'open' } });
    const order = (await f.call(s.customer, s.orderPath)).json().order;
    expect(order).toMatchObject({ canCancel: false, paymentStatus: 'approved' });
    expect((await f.call(s.customer, s.orderPath + '/cancel', 'POST', {
      expectedRevision: order.revision, clientKey: randomUUID(),
    })).statusCode).toBe(409);
    await expect(f.db.query(`UPDATE marketplace_service_cases SET status='resolved',resolved_at=clock_timestamp(),revision=revision+1
      WHERE id=$1`, [view.case.id])).rejects.toMatchObject({ code: '23514' });
  });

  it('espelha revogação de insumo principal, expurga contexto e conserva decisão numérica', async () => {
    const s = await reviewStarted();
    const revoked = await f.call(s.customer, `${s.materials}/${s.grantId}/revoke`, 'POST', {
      expectedMaterialsRevision: 1, clientKey: randomUUID(),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    const { cases: [item] } = await list(s.customer, s.order.id);
    expect(item).toMatchObject({ reason: 'material_unavailable', status: 'open', revision: 1 });
    const peer = cases(s.order.id) + '/' + item.id;
    const note = { expectedRevision: item.revision, clientKey: randomUUID(), narrative: 'Meu relato reservado sobre o insumo.' };
    expect((await f.call(s.customer, peer + '/responses', 'POST', note)).statusCode).toBe(201);
    expect((await detail(s.mentor, peer)).narratives).toEqual([]);
    const evidence = await detail(s.operator, backoffice + '/' + item.id);
    expect(evidence).toMatchObject({ remainingGrossCents: 10000, evidence: { booking: null, attendance: null, delivery: { version: null } } });
    expect(JSON.stringify(evidence)).not.toContain(s.grantId);
    expect(JSON.stringify(evidence)).not.toContain(s.recording.id);
    expect((await f.call(s.stranger, peer)).statusCode).toBe(404);
    expect((await f.call(s.customer, backoffice + '/' + item.id)).statusCode).toBe(403);

    const scope = { orgId: s.mentor.orgId, userId: s.mentor.userId };
    const manifest = await privacyPlan(f.db, f.storage, scope);
    await applyPrivacy(f.db, f.storage, scope, manifest.fingerprint);
    const retained = await detail(s.operator, backoffice + '/' + item.id);
    expect(retained).toMatchObject({ case: { status: 'open', reason: 'material_unavailable' }, canDecide: true,
      evidence: null, facts: [], narratives: [], remainingGrossCents: 10000 });
    const input = { action: 'refund', grossCents: 'remaining', expectedRevision: retained.case.revision,
      clientKey: randomUUID(), reason: 'Encerrar o pagamento do caso.', releasePayout: false } as const;
    const settled = await decide(s.operator, item.id, input);
    expect(settled.statusCode, settled.body).toBe(200);
    expect(settled.json()).toMatchObject({ case: { status: 'resolved' }, narratives: [],
      decision: { refund: { grossCents: 10000, remainingGrossCents: 0 } } });
    expect((await decide(s.operator, item.id, input)).json().replay).toBe(true);
  });

  it('mantém a segunda disputa com saldo no foco de operação após estorno parcial', async () => {
    const s = await reviewStarted(), reviewPath = s.orderPath + '/human-review';
    const doc = newHumanReviewDraft(s.review.context!);
    doc.summary = 'Avaliação humana de teste.';
    doc.strengths = ['Abertura direta.'];
    doc.practicePlan = ['Repetir a abertura.'];
    for (const item of doc.observations) {
      item.level = s.review.context!.criteria.find(criterion => criterion.id === item.criterionId)!.observable ? 3 : null;
      item.rationale = 'Observação sintética.';
      item.recommendation = 'Pratique outra pausa.';
    }
    const saved = await f.call(s.mentor, reviewPath + '/draft', 'PUT', {
      expectedRevision: s.review.revision, clientKey: randomUUID(), document: doc,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const sent = await f.call(s.mentor, reviewPath + '/submit', 'POST', {
      expectedRevision: saved.json().review.revision, clientKey: randomUUID(),
    });
    expect(sent.statusCode, sent.body).toBe(201);
    const accepted = await f.call(s.customer, reviewPath + '/accept', 'POST', {
      expectedRevision: sent.json().review.revision, clientKey: randomUUID(),
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    async function dispute(narrative: string) {
      const page = await list(s.customer, s.order.id);
      expect(page.allowedReasons).toContain('quality_disputed');
      const result = await f.call(s.customer, cases(s.order.id), 'POST', {
        reason: 'quality_disputed', narrative, expectedOrderRevision: page.orderRevision, clientKey: randomUUID(),
      });
      expect(result.statusCode, result.body).toBe(201);
      return result.json<MarketplaceServiceCaseDetail>();
    }
    const first = await dispute('Contestação sintética da avaliação.');
    const partial = await decide(s.operator, first.case.id, { expectedRevision: first.case.revision, action: 'refund', grossCents: 1000,
      clientKey: randomUUID(), reason: 'Corrigir a parte contestada.', releasePayout: false });
    expect(partial.statusCode, partial.body).toBe(200);
    const second = await dispute('Outra parte da entrega necessita decisão.');
    expect(second).toMatchObject({ case: { status: 'open' }, remainingGrossCents: 9000 });
    const focus = await f.call(s.customer, '/api/marketplace/me/orders?focus=operation');
    expect(focus.statusCode, focus.body).toBe(200);
    expect(focus.json().orders).toContainEqual(expect.objectContaining({ id: s.order.id, status: 'cancelled' }));
  });

  it('reconcilia prazo e suspensão idempotentemente e permite resposta da pessoa suspensa', async () => {
    const s = await reviewStarted();
    fixed = Date.parse(s.review.deliveryDueAt!) + 1;
    const scan = () => reconcileMarketplaceServiceCases(f.db, { clock: async () => new Date(fixed!) });
    expect(await scan()).toMatchObject({ observed: 1 });
    expect(await scan()).toMatchObject({ observed: 0 });
    const [item] = (await list(s.customer, s.order.id)).cases;
    expect(item).toMatchObject({ reason: 'late_delivery', status: 'open' });
    expect((await f.decide(s.operator, s.mentor, 'suspend')).statusCode).toBe(200);
    expect(await scan()).toMatchObject({ observed: 1 });
    expect(await scan()).toMatchObject({ observed: 0 });
    const endpoint = cases(s.order.id) + '/' + item.id;
    const view = await detail(s.mentor, endpoint);
    expect(view).toMatchObject({ case: { revision: 2 }, canRespond: true, evidence: null });
    const input = { expectedRevision: view.case.revision, clientKey: randomUUID(), narrative: 'Resposta reservada da pessoa suspensa.' };
    const posted = await f.call(s.mentor, endpoint + '/responses', 'POST', input);
    expect(posted.statusCode, posted.body).toBe(201);
    expect((await f.call(s.mentor, endpoint + '/responses', 'POST', input)).json().replay).toBe(true);
    expect((await f.call(s.mentor, endpoint + '/responses', 'POST', { ...input, narrative: 'Texto diferente' })).statusCode).toBe(409);
    expect((await detail(s.customer, endpoint)).narratives).toEqual([]);
    const operator = await detail(s.operator, backoffice + '/' + item.id);
    expect(operator.facts.map(fact => fact.reason).sort()).toEqual(['late_delivery', 'mentor_suspended']);
    expect(operator.narratives).toMatchObject([{ side: 'mentor', text: input.narrative }]);
  });

  it('espelha ausência e contestação de aula e serializa dois operadores sem apagar o encontro', async () => {
    const s = await setup('private_lesson'), booking = s.order.booking!, lesson = s.orderPath + '/lesson';
    fixed = Date.parse(booking.endsAt) + 1;
    const initial = (await f.call(s.customer, lesson)).json<PrivateLessonView>();
    const reports = async (actor: JourneyActor, revision: number, claim: string) => f.call(actor, lesson + '/attendance', 'POST', {
      expectedRevision: revision, expectedBookingId: booking.id, claim, clientKey: randomUUID(),
    });
    const absent = await reports(s.customer, initial.revision, 'other_absent');
    expect(absent.statusCode, absent.body).toBe(200);
    const [item] = (await list(s.customer, s.order.id)).cases;
    expect(item).toMatchObject({ reason: 'absence_reported', revision: 1 });
    const contested = await reports(s.mentor, absent.json().lesson.revision, 'held');
    expect(contested.statusCode, contested.body).toBe(200);
    const view = await detail(s.operator, backoffice + '/' + item.id);
    expect(view).toMatchObject({ case: { reason: 'attendance_disputed', revision: 2 },
      evidence: { booking: { bookingId: booking.id }, attendance: { client: 'other_absent', mentor: 'held' } } });
    expect(view.facts.map(fact => [fact.reason, fact.side]).sort()).toEqual([
      ['absence_reported', 'client'], ['attendance_disputed', 'mentor'],
    ]);
    const another = await f.actor('backoffice', ['operator']);
    const actions = [s.operator, another].map(actor => ({
      actor, input: { expectedRevision: view.case.revision, action: 'refund', grossCents: 2500,
        clientKey: randomUUID(), reason: 'Decisão fundamentada no atendimento parcial.', releasePayout: false } as const,
    }));
    const outcomes = await Promise.all(actions.map(({ actor, input }) => decide(actor, item.id, input)));
    expect(outcomes.map(result => result.statusCode).sort(), outcomes.map(result => result.body).join('\n')).toEqual([200, 409]);
    const winner = actions[outcomes.findIndex(result => result.statusCode === 200)];
    expect((await decide(winner.actor, item.id, winner.input)).json()).toMatchObject({ replay: true, decision: {
      refund: { grossCents: 2500, commissionCents: 250, mentorCents: 2250, remainingGrossCents: 7500 },
    } });
    expect((await f.db.query('SELECT status FROM marketplace_bookings WHERE id=$1', [booking.id])).rows).toEqual([{ status: 'confirmed' }]);
    expect((await f.db.query('SELECT kind FROM marketplace_money_entries WHERE order_id=$1 ORDER BY kind', [s.order.id])).rows)
      .toEqual([{ kind: 'capture' }, { kind: 'partial_refund' }]);
    expect((await f.db.query('SELECT status FROM marketplace_orders WHERE id=$1', [s.order.id])).rows).toEqual([{ status: 'cancelled' }]);
  });

  it('espelha cancelamento tardio da mentoria e libera os encontros futuros ao decidir', async () => {
    const s = await setup('development_mentoring'), first = s.order.booking!;
    const secondStartsAt = new Date(Date.parse(first.startsAt) + 2 * 24 * hour).toISOString();
    const second = await f.call(s.customer, s.orderPath + '/program/meetings/2/booking', 'POST', {
      expectedRevision: 1, startsAt: secondStartsAt, clientKey: randomUUID(),
    });
    expect(second.statusCode, second.body).toBe(201);
    const next = second.json<MarketplaceProgramMeetingView>().booking!;
    fixed = Date.parse(first.startsAt) - hour;
    const canceled = await f.call(s.customer, s.orderPath + '/cancel', 'POST', {
      expectedRevision: s.order.revision, expectedBookingId: first.id, expectedCancellationMode: 'operational', clientKey: randomUUID(),
    });
    expect(canceled.statusCode, canceled.body).toBe(200);
    const [item] = (await list(s.customer, s.order.id)).cases;
    expect(item).toMatchObject({ status: 'open', reason: 'cancellation_requested', serviceType: 'development_mentoring' });
    const closed = await decide(s.operator, item.id, { expectedRevision: item.revision, action: 'close_without_refund',
      clientKey: randomUUID(), reason: 'Encerrar os encontros futuros mantendo a cobrança deste cenário.', releasePayout: false });
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json()).toMatchObject({ case: { status: 'resolved' }, decision: { action: 'close_without_refund', refund: null } });
    expect((await f.db.query('SELECT status FROM marketplace_bookings WHERE id=ANY($1::uuid[])', [[first.id, next.id]])).rows)
      .toEqual([{ status: 'released' }, { status: 'released' }]);
    expect((await f.db.query('SELECT kind FROM marketplace_money_entries WHERE order_id=$1', [s.order.id])).rows).toEqual([{ kind: 'capture' }]);
  });
});
