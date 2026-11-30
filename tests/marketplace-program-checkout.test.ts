import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JourneyActor } from './client-journey-fixture.js';
import { createMarketplaceOrderFixture, orders, ownOrders } from './marketplace-order-fixture.js';
import type { CheckoutSource, MarketplaceOrder, MarketplacePaymentOutcome } from '../server/marketplace-order-contract.js';
import type { MarketplaceProgramView } from '../server/marketplace-program-contract.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import { offerProfessional } from './mentor-offer-fixture.js';

const day = 86_400_000;
const slotInDays = (days: number, hour = 10) => {
  const date = new Date(Date.now() + days * day);
  date.setUTCHours(hour, 0, 0, 0);
  return date.toISOString();
};

function utcBusinessDeadline(endsAt: string, businessDays: number) {
  const result = new Date(endsAt);
  for (let counted = 0; counted < businessDays;) {
    result.setUTCDate(result.getUTCDate() + 1);
    if (result.getUTCDay() > 0 && result.getUTCDay() < 6) counted++;
  }
  return result.toISOString();
}

describe('AV13: agenda, liquidação e materiais do programa', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  let fixedNow: number | null = null;
  const clockSequence: number[] = [];
  const approvals = new Map<string, () => Promise<MarketplacePaymentOutcome>>();
  beforeAll(async () => {
    f = await createMarketplaceOrderFixture({
      services: ['development_mentoring'], requireDevelopmentMentoringBooking: true,
      paymentOutcome: ({ eventId }) => approvals.get(eventId)?.() ?? 'approved',
    }, { offsetMs: (databaseNow) => {
      const now = clockSequence.shift() ?? fixedNow ?? databaseNow.getTime();
      return now - databaseNow.getTime();
    } });
  });
  beforeEach(() => { fixedNow = null; clockSequence.length = 0; });
  afterAll(async () => { await f?.close(); });

  async function setup() {
    const context = await f.setup();
    await openCalendar(context.mentor);
    return context;
  }

  async function openCalendar(mentor: JourneyActor) {
    const calendar = await f.call(mentor, '/api/marketplace/me/calendar', 'PUT', {
      expectedRevision: 0, timeZone: 'UTC', exceptions: [], minNoticeMinutes: 0,
      bufferBeforeMinutes: 5, bufferAfterMinutes: 15,
      weekly: Array.from({ length: 7 }, (_, index) => ({ weekday: index + 1, startMinute: 480, endMinute: 1080 })),
    });
    expect(calendar.statusCode, calendar.body).toBe(200);
  }

  async function getSource(mentor: JourneyActor, service: 'development_mentoring' | 'private_lesson'): Promise<CheckoutSource> {
    const offer = await f.offer(mentor, service);
    return { kind: 'offer', offerId: offer.id, offerVersion: offer.published!.version };
  }

  function pay(customer: JourneyActor, order: MarketplaceOrder, eventId = randomUUID()) {
    return f.call(customer, `${orders}/${order.id}/simulate-payment`, 'POST', { eventId });
  }

  async function approve(customer: JourneyActor, order: MarketplaceOrder) {
    const response = await pay(customer, order);
    expect(response.statusCode, response.body).toBe(200);
    const paid = response.json<{ order: MarketplaceOrder }>().order;
    expect(paid).toMatchObject({ paymentStatus: 'approved', booking: { status: 'confirmed', id: order.booking!.id } });
    return paid;
  }

  async function readProgram(actor: JourneyActor, order: MarketplaceOrder) {
    const response = await f.call(actor, `${orders}/${order.id}/program`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<MarketplaceProgramView>();
  }

  async function grantRecording(customer: JourneyActor, order: MarketplaceOrder) {
    const { id: recordingId } = await f.recording(customer);
    const root = `${orders}/${order.id}/materials`;
    const input = { expectedMaterialsRevision: 0, resource: { kind: 'recording', recordingId } };
    const preview = await f.call(customer, root + '/preview', 'POST', input);
    expect(preview.statusCode, preview.body).toBe(200);
    const { previewFingerprint, expiresAt, noticeVersion, available } = preview.json();
    expect(available).toBe(true);
    const granted = await f.call(customer, root + '/grants', 'POST', {
      ...input, previewFingerprint, noticeVersion, clientKey: randomUUID(), consentConfirmed: true,
    });
    expect(granted.statusCode, granted.body).toBe(201);
    const grant = granted.json().materials.grants[0] as { id: string; resource: { mediaUrl: string } };
    return { ...grant, expiresAt: String(expiresAt), root };
  }

  async function publishPlan(mentor: JourneyActor, order: MarketplaceOrder) {
    const program = await readProgram(mentor, order);
    const response = await f.call(mentor, `${orders}/${order.id}/program/plan`, 'POST', {
      clientKey: randomUUID(), expectedRevision: program.revision, diagnosis: 'Diagnóstico sintético',
      objectives: ['Falar com clareza'],
      items: [
        { id: randomUUID(), kind: 'milestone', title: 'Organizar uma fala', description: 'Defina a abertura e o objetivo.', dueOn: null, required: true },
        { id: randomUUID(), kind: 'task', title: 'Praticar a abertura', description: 'Grave uma nova tentativa.', dueOn: null, required: true },
      ],
    });
    expect(response.statusCode, response.body).toBe(201);
  }

  it('congela o período na prévia e confirma o programa com capacidade compartilhada com aula', async () => {
    const { customer, mentor, stranger } = await setup();
    const programSource = await getSource(mentor, 'development_mentoring');
    const lessonSource = await getSource(mentor, 'private_lesson');
    const startsAt = slotInDays(3);
    const bootstrap = await f.preview(customer, programSource);
    expect(bootstrap).toMatchObject({ bookingSlot: null, programWindow: null });
    expect((await f.call(customer, ownOrders, 'POST', {
      source: programSource, previewFingerprint: bootstrap.previewFingerprint, clientKey: randomUUID(), termsConfirmed: true,
    })).statusCode).toBe(409);
    const list = await f.call(customer, ownOrders + '/slots', 'POST', { source: programSource, from: startsAt.slice(0, 10), days: 1 });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().slots).toEqual(expect.arrayContaining([expect.objectContaining({ startsAt })]));
    const previews = await Promise.all([f.preview(customer, programSource, startsAt), f.preview(stranger, lessonSource, startsAt)]);
    const [programPreview] = previews;
    const endsAt = new Date(Date.parse(startsAt) + 28 * day).toISOString();
    expect(programPreview.programWindow).toEqual({
      startsAt, endsAt, responseClosesAt: utcBusinessDeadline(endsAt, 2), timeZone: 'UTC',
    });
    const results = await Promise.all([customer, stranger].map((actor, index) => f.call(actor, ownOrders, 'POST', {
      source: [programSource, lessonSource][index], startsAt, previewFingerprint: previews[index].previewFingerprint,
      clientKey: randomUUID(), termsConfirmed: true,
    })));
    expect(results.map(response => response.statusCode).sort(), results.map(response => response.body).join('\n')).toEqual([201, 409]);
    const reserved = results[0].statusCode === 201
      ? results[0].json<{ order: MarketplaceOrder }>().order
      : (await f.create(customer, programSource, slotInDays(4))).order;
    const paid = await approve(customer, reserved);
    const program = await readProgram(customer, paid);
    expect(paid.finance.policyVersion).toBe('marketplace-payment-development-v1');
    expect(program).toMatchObject({ startsAt: paid.booking!.startsAt, timeZone: 'UTC',
      terms: { durationWeeks: 4, meetingCount: 2, meetingMinutes: 50, checkInsPerWeek: 1, responseBusinessDays: 2 } });
    expect(program.activityEndsAt).toBe(new Date(Date.parse(paid.booking!.startsAt) + 28 * day).toISOString());
    expect(program.closesAt).toBe(utcBusinessDeadline(program.activityEndsAt!, 2));
    expect((await f.db.query('SELECT count(*)::int AS total FROM marketplace_program_meetings WHERE order_id=$1',
      [paid.id])).rows[0].total).toBe(2);
  });

  it('concilia uma aprovação de proposta depois da expiração sem ativar programa ou seleção', async () => {
    const { customer, mentor } = await setup();
    const { source } = await f.selection(customer, mentor, 'development_mentoring');
    const { order } = await f.create(customer, source, slotInDays(2));
    const eventId = randomUUID();
    let entered!: () => void, release!: (outcome: MarketplacePaymentOutcome) => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    approvals.set(eventId, () => { entered(); return new Promise(resolve => { release = resolve; }); });
    const pending = pay(customer, order, eventId);
    await Promise.race([ready, pending.then(response => { throw new Error(response.body); })]);
    fixedNow = Date.parse(order.checkoutExpiresAt) + 1;
    release('approved');
    const response = await pending;
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().order).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded', cancellationReason: 'booking_unavailable' });
    expect((await pay(customer, order, eventId)).json().replay).toBe(true);
    expect((await f.db.query('SELECT 1 FROM marketplace_development_programs WHERE order_id=$1', [order.id])).rowCount).toBe(0);
    const capture = await f.db.query('SELECT kind FROM marketplace_money_entries WHERE order_id=$1 ORDER BY kind', [order.id]);
    expect(capture.rows).toEqual([{ kind: 'capture' }, { kind: 'full_refund' }]);
  });

  it('aplica estorno no limite de 24h antes de atividade e preserva a captura após publicar plano', async () => {
    const { customer, mentor } = await setup();
    const source = await getSource(mentor, 'development_mentoring'), startsAt = slotInDays(4);
    const paid = await approve(customer, (await f.create(customer, source, startsAt)).order);
    const cancel = (order: MarketplaceOrder, mode: string, clientKey = randomUUID()) => f.call(customer, `${orders}/${order.id}/cancel`, 'POST', {
      clientKey, expectedRevision: order.revision, expectedBookingId: order.booking!.id, expectedCancellationMode: mode,
    });
    fixedNow = Date.parse(startsAt) - day;
    const refunded = await cancel(paid, 'full_refund');
    expect(refunded.statusCode, refunded.body).toBe(200);
    expect(refunded.json().order).toMatchObject({ paymentStatus: 'refunded', booking: { status: 'released' } });

    fixedNow = null;
    const active = await approve(customer, (await f.create(customer, source, startsAt)).order);
    await publishPlan(mentor, active);
    expect((await cancel(active, 'full_refund')).statusCode).toBe(409);
    const key = randomUUID();
    const forwarded = await cancel(active, 'operational', key);
    expect(forwarded.statusCode, forwarded.body).toBe(200);
    expect(forwarded.json().order).toMatchObject({ cancellationPending: true, paymentStatus: 'approved', programCase: { reason: 'cancellation_requested' } });
    expect((await cancel(active, 'operational', key)).json().replay).toBe(true);
  });

  it('limita a autorização de mídia ao programa e expurga os encontros preservando o comprovante', async () => {
    const { customer, mentor, stranger } = await setup();
    const source = await getSource(mentor, 'development_mentoring');
    const { order } = await f.create(customer, source, slotInDays(2));
    const paid = await approve(customer, order);
    await publishPlan(mentor, paid);
    const program = await readProgram(customer, paid);
    const { expiresAt, root, resource: { mediaUrl } } = await grantRecording(customer, paid);
    expect(Date.parse(expiresAt)).toBeLessThanOrEqual(Date.parse(program.activityEndsAt!));
    expect((await f.call(mentor, mediaUrl, 'HEAD')).statusCode).toBe(200);
    expect((await f.call(stranger, mediaUrl, 'HEAD')).statusCode).toBe(404);
    fixedNow = Date.parse(program.activityEndsAt!);
    expect((await f.call(mentor, mediaUrl, 'HEAD')).statusCode).toBe(403);
    expect((await f.call(customer, root)).json()).toMatchObject({ canGrant: false, grants: [{ resource: null }] });

    fixedNow = null;
    const scope = { orgId: mentor.orgId, userId: mentor.userId };
    const manifest = await privacyPlan(f.db, f.storage, scope);
    expect(manifest.marketplace).toMatchObject({ developmentPrograms: 1, programMeetings: 2, programPlanVersions: 1, bookings: 1 });
    await applyPrivacy(f.db, f.storage, scope, manifest.fingerprint);
    expect((await f.db.query('SELECT 1 FROM marketplace_development_programs WHERE order_id=$1', [order.id])).rowCount).toBe(0);
    const read = await f.call(customer, `${orders}/${order.id}`);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().order).toMatchObject({ document: null, booking: null, finance: paid.finance,
      paymentStatus: 'approved', programCase: { reason: 'privacy_removed' } });
  });

  it('isola dois programas do mesmo cliente e só vincula a concessão do próprio pedido', async () => {
    const { customer, mentor, operator, person } = await setup();
    const otherMentor = await person(['mentor']);
    await f.db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [otherMentor.orgId, otherMentor.userId]);
    expect((await f.save(otherMentor, 0, offerProfessional)).statusCode).toBe(200);
    expect((await f.submit(otherMentor)).statusCode).toBe(200);
    expect((await f.decide(operator, otherMentor, 'approve')).statusCode).toBe(200);
    await openCalendar(otherMentor);
    const first = await approve(customer, (await f.create(customer, await getSource(mentor, 'development_mentoring'), slotInDays(2))).order);
    const second = await approve(customer, (await f.create(customer, await getSource(otherMentor, 'development_mentoring'), slotInDays(3))).order);
    const evidence = await grantRecording(customer, first);
    fixedNow = Date.parse(second.booking!.startsAt) + 3_600_000;
    const firstView = await readProgram(customer, first), secondView = await readProgram(customer, second);
    expect(firstView.canOpenCheckIn && secondView.canOpenCheckIn).toBe(true);
    const checkIn = (id: string, expectedRevision: number) => f.call(customer, `${orders}/${id}/program/check-ins`, 'POST', {
      expectedRevision, clientKey: randomUUID(), message: 'Prática autorizada para este programa.', grantId: evidence.id,
    });
    expect((await checkIn(second.id, secondView.revision)).statusCode).toBe(422);
    const sent = await checkIn(first.id, firstView.revision);
    expect(sent.statusCode, sent.body).toBe(201);
    expect((await readProgram(mentor, first)).checkIns[0].evidence).toEqual({ state: 'available', grantId: evidence.id });
    expect((await f.call(otherMentor, `${orders}/${first.id}/program`)).statusCode).toBe(404);
    expect((await f.call(otherMentor, evidence.resource.mediaUrl, 'HEAD')).statusCode).toBe(404);
    expect((await readProgram(otherMentor, second)).checkIns).toEqual([]);
    expect((await f.db.query('SELECT 1 FROM wallets WHERE user_id=$1', [customer.userId])).rowCount).toBe(0);
  });

  it('recusa anexar uma concessão que expira entre a consulta e o registro do check-in', async () => {
    const { customer, mentor } = await setup();
    const { order } = await f.create(customer, await getSource(mentor, 'development_mentoring'), slotInDays(8));
    const paid = await approve(customer, order);
    const evidence = await grantRecording(customer, paid);
    const expiry = Date.parse(evidence.expiresAt);
    fixedNow = expiry - 1;
    const before = await readProgram(customer, paid);
    expect(before.canOpenCheckIn).toBe(true);
    expect(Date.parse(before.activityEndsAt!)).toBeGreaterThan(expiry);
    clockSequence.push(expiry - 1, expiry - 1, expiry);
    const result = await f.call(customer, `${orders}/${paid.id}/program/check-ins`, 'POST', {
      expectedRevision: before.revision, clientKey: randomUUID(), message: 'Evidência no limite da concessão.', grantId: evidence.id,
    });
    expect(result.statusCode, result.body).toBe(422);
    expect(result.json().error).toContain('somente o texto');
    expect(clockSequence).toHaveLength(0);
    expect((await readProgram(customer, paid)).checkIns).toEqual([]);
    fixedNow = expiry;
    const revised = await f.call(customer, `${orders}/${paid.id}/program/check-ins`, 'POST', {
      expectedRevision: before.revision, clientKey: randomUUID(), message: 'Evidência no limite da concessão.',
    });
    expect(revised.statusCode, revised.body).toBe(201);
    expect(revised.json().program.checkIns[0]).toMatchObject({ message: 'Evidência no limite da concessão.', evidence: { state: 'none' } });
  });

  it('aceita o plano de 24 itens com as descrições Unicode previstas pelo contrato', async () => {
    const { customer, mentor } = await setup();
    const { order } = await f.create(customer, await getSource(mentor, 'development_mentoring'), slotInDays(2));
    const paid = await approve(customer, order);
    const program = await readProgram(mentor, paid);
    const input = {
      expectedRevision: program.revision, clientKey: randomUUID(), diagnosis: 'Plano com descrição em Unicode',
      objectives: ['Melhorar a comunicação'],
      items: Array.from({ length: 24 }, (_, index) => ({
        id: randomUUID(), kind: index === 0 ? 'milestone' : 'task',
        title: 'Item ' + (index + 1), description: '界'.repeat(1000), dueOn: null, required: true,
      })),
    };
    expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(64 * 1024);
    const result = await f.call(mentor, `${orders}/${paid.id}/program/plan`, 'POST', input);
    expect(result.statusCode, result.body.slice(0, 800)).toBe(201);
    expect(result.json().program.plan.items).toHaveLength(24);
  });
});
