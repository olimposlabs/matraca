import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CheckoutPreview, CheckoutSource, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { MarketplaceBookingView, MarketplaceSlotsView } from '../server/marketplace-calendar-contract.js';
import type { PrivateLessonCommandResult, PrivateLessonView } from '../server/marketplace-private-lesson-contract.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import { completeOffer, createMentorOfferFixture } from './mentor-offer-fixture.js';
import { orders, ownOrders } from './marketplace-order-fixture.js';

const oneDay = 24 * 60 * 60 * 1000;
const privateUrl = 'https://meeting.example.test/aula?entry=PRIVATE_DESTINATION';
const summary = { summary: 'A abertura da apresentação ficou mais clara.', nextStep: 'Pratique outra abertura de 30 segundos.' };
const command = (view: PrivateLessonView) => ({
  expectedRevision: view.revision, expectedBookingId: view.booking!.id, clientKey: randomUUID(),
});

describe('AV12: encontro particular, presença e entrega', () => {
  let f: Awaited<ReturnType<typeof createMentorOfferFixture>>;
  let offsetMs = 0;
  beforeAll(async () => {
    f = await createMentorOfferFixture({
      marketplaceCheckoutFixture: { services: ['private_lesson'], requirePrivateLessonBooking: true },
      marketplaceClockFixture: { offsetMs: () => offsetMs },
    });
  });
  afterAll(async () => { await f?.close(); });

  async function checkout(format: 'online' | 'in_person' = 'online') {
    offsetMs = 0;
    const mentor = await f.approved();
    async function customer() {
      const user = await f.seedUser({ org: mentor, roles: ['student'] });
      return { ...user, cookie: await f.seedSession(user) };
    }
    const buyer = await customer(), unrelated = await customer();
    const calendar = await f.call(mentor, '/api/marketplace/me/calendar', 'PUT', {
      expectedRevision: 0, timeZone: 'UTC', minNoticeMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
      weekly: Array.from({ length: 7 }, (_, index) => ({ weekday: index + 1, startMinute: 540, endMinute: 1020 })),
      exceptions: [],
    });
    expect(calendar.statusCode, calendar.body).toBe(200);
    const draft = completeOffer('private_lesson');
    if (draft.serviceType !== 'private_lesson') throw new Error('A fixture deve usar oferta de aula particular.');
    const created = await f.create(mentor, { ...draft, format });
    expect(created.statusCode, created.body).toBe(201);
    const published = await f.publish(mentor, created.json().offer);
    expect(published.statusCode, published.body).toBe(200);
    const offer = published.json().offer;
    const source: CheckoutSource = { kind: 'offer', offerId: offer.id, offerVersion: offer.published.version };
    const from = new Date(Date.now() + 2 * oneDay).toISOString().slice(0, 10);
    const slots = await f.call(buyer, `${ownOrders}/slots`, 'POST', { source, from, days: 2 });
    expect(slots.statusCode, slots.body).toBe(200);
    const startsAt = slots.json<MarketplaceSlotsView>().slots[0].startsAt;
    const preview = await f.call(buyer, `${ownOrders}/preview`, 'POST', { source, startsAt });
    expect(preview.statusCode, preview.body).toBe(200);
    const placed = await f.call(buyer, ownOrders, 'POST', {
      source, startsAt, previewFingerprint: preview.json<CheckoutPreview>().previewFingerprint,
      clientKey: randomUUID(), termsConfirmed: true,
    });
    expect(placed.statusCode, placed.body).toBe(201);
    const { order } = placed.json<{ order: MarketplaceOrder }>();
    const orderPath = `${orders}/${order.id}`, lessonPath = `${orderPath}/lesson`;
    async function pay() {
      const payment = await f.call(buyer, `${orderPath}/simulate-payment`, 'POST', { eventId: randomUUID() });
      expect(payment.statusCode, payment.body).toBe(200);
      expect(payment.json().order.paymentStatus).toBe('approved');
      const lesson = await f.call(mentor, lessonPath);
      expect(lesson.statusCode, lesson.body).toBe(200);
      const view = lesson.json<PrivateLessonView>();
      expect(view).toMatchObject({ status: 'scheduled', revision: 1, booking: { status: 'confirmed', startsAt }, canSetVenue: true });
      return view;
    }
    return { buyer, mentor, unrelated, offer, order, orderPath, lessonPath, pay };
  }

  async function bothPresent(
    item: Awaited<ReturnType<typeof checkout>>, view: PrivateLessonView,
  ): Promise<PrivateLessonView> {
    offsetMs = Date.parse(view.booking!.endsAt) - Date.now() + 60_000;
    const first = await f.call(item.mentor, `${item.lessonPath}/attendance`, 'POST', { ...command(view), claim: 'held' });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().lesson).toMatchObject({ status: 'awaiting_attendance', canPublishSummary: false });
    const second = await f.call(item.buyer, `${item.lessonPath}/attendance`, 'POST', { ...command(first.json().lesson), claim: 'held' });
    expect(second.statusCode, second.body).toBe(200);
    return second.json<PrivateLessonCommandResult>().lesson;
  }

  it('só mostra link ou endereço aos participantes elegíveis de encontro pago e vigente', async () => {
    const item = await checkout();
    expect((await f.call(item.buyer, item.lessonPath)).json()).toMatchObject({ status: 'awaiting_booking', venue: null, booking: null });
    const view = await item.pay();
    const venue = { kind: 'online', url: privateUrl };
    expect((await f.call(item.buyer, `${item.lessonPath}/venue`, 'PUT', { ...command(view), venue })).statusCode).toBe(403);
    expect((await f.call(item.mentor, `${item.lessonPath}/venue`, 'PUT', {
      ...command(view), venue: { kind: 'online', url: 'javascript:alert(1)' },
    })).statusCode).toBe(400);
    expect((await f.call(item.mentor, `${item.lessonPath}/venue`, 'PUT', {
      ...command(view), venue: { kind: 'online', url: 'https://user:password@meeting.example.test/' },
    })).statusCode).toBe(400);
    expect((await f.call(item.mentor, `${item.lessonPath}/venue`, 'PUT', {
      ...command(view), venue: { kind: 'in_person', address: 'Local de ensaio' },
    })).statusCode).toBe(400);
    const set = await f.call(item.mentor, `${item.lessonPath}/venue`, 'PUT', { ...command(view), venue });
    expect(set.statusCode, set.body).toBe(200);
    expect((await f.call(item.buyer, item.lessonPath)).json()).toMatchObject({ venue });
    expect((await f.call(item.unrelated, item.lessonPath)).statusCode).toBe(404);
    const operator = await f.call(f.operator, `/api/backoffice/marketplace/orders/${item.order.id}`);
    expect(operator.statusCode, operator.body).toBe(200);
    expect(operator.body).not.toContain('PRIVATE_DESTINATION');
    const catalog = await f.call(item.buyer, `/api/marketplace/offers/${item.offer.id}`);
    expect(catalog.statusCode, catalog.body).toBe(200);
    expect(catalog.body).not.toContain('PRIVATE_DESTINATION');
    offsetMs = Date.parse(view.booking!.endsAt) - Date.now() + 60_000;
    expect((await f.call(item.buyer, item.lessonPath)).json()).toMatchObject({ venue: null, reminderAt: null });
  });

  it('retira o destino imediatamente após a suspensão do mentor', async () => {
    const item = await checkout(), view = await item.pay();
    const set = await f.call(item.mentor, `${item.lessonPath}/venue`, 'PUT', {
      ...command(view), venue: { kind: 'online', url: privateUrl },
    });
    expect(set.statusCode, set.body).toBe(200);
    const suspended = await f.decide(f.operator, item.mentor, 'suspend');
    expect(suspended.statusCode, suspended.body).toBe(200);
    expect((await f.call(item.buyer, item.lessonPath)).json()).toMatchObject({ venue: null, canReportAttendance: false });
    expect((await f.call(item.mentor, item.lessonPath)).json()).toMatchObject({ status: 'removed', venue: null, canSetVenue: false });
  });

  it('exige duas confirmações, congela autoria e aceita o resumo apenas pelo cliente', async () => {
    const item = await checkout(), scheduled = await item.pay();
    expect((await f.call(item.buyer, `${item.lessonPath}/attendance`, 'POST', { ...command(scheduled), claim: 'held' })).statusCode).toBe(409);
    offsetMs = Date.parse(scheduled.booking!.endsAt) - Date.now() + 60_000;
    const elapsed = (await f.call(item.mentor, item.lessonPath)).json<PrivateLessonView>();
    expect(elapsed).toMatchObject({ status: 'awaiting_attendance', attendance: { client: null, mentor: null } });
    expect((await f.call(item.mentor, `${item.lessonPath}/summary`, 'POST', { ...command(elapsed), ...summary })).statusCode).toBe(409);
    const mentorInput = { ...command(elapsed), claim: 'held' };
    const first = await f.call(item.mentor, `${item.lessonPath}/attendance`, 'POST', mentorInput);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().lesson).toMatchObject({ status: 'awaiting_attendance', canPublishSummary: false });
    const retry = await f.call(item.mentor, `${item.lessonPath}/attendance`, 'POST', mentorInput);
    expect(retry.json()).toMatchObject({ replay: true, lesson: { attendance: { client: null, mentor: 'held' } } });
    expect((await f.call(item.mentor, `${item.lessonPath}/attendance`, 'POST', { ...mentorInput, claim: 'other_absent' })).statusCode).toBe(409);
    const second = await f.call(item.buyer, `${item.lessonPath}/attendance`, 'POST', { ...command(first.json().lesson), claim: 'held' });
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json().lesson).toMatchObject({ status: 'awaiting_summary', canPublishSummary: false });
    const publishInput = { ...command(second.json().lesson), ...summary };
    expect((await f.call(item.buyer, `${item.lessonPath}/summary`, 'POST', publishInput)).statusCode).toBe(403);
    const delivered = await f.call(item.mentor, `${item.lessonPath}/summary`, 'POST', publishInput);
    expect(delivered.statusCode, delivered.body).toBe(201);
    expect(delivered.json().lesson).toMatchObject({ status: 'delivered', summary: { ...summary, authorLabel: 'Pessoa profissional' } });
    const materials = item.orderPath + '/materials';
    const { id: recordingId } = await f.recording(item.buyer);
    const materialInput = { resource: { kind: 'recording', recordingId }, expectedMaterialsRevision: 0 };
    const preview = await f.call(item.buyer, materials + '/preview', 'POST', materialInput);
    expect(preview.statusCode, preview.body).toBe(200);
    const { noticeVersion, previewFingerprint } = preview.json();
    const grant = await f.call(item.buyer, materials + '/grants', 'POST', {
      ...materialInput, noticeVersion, previewFingerprint, clientKey: randomUUID(), consentConfirmed: true,
    });
    expect(grant.statusCode, grant.body).toBe(201);
    const edit = { ...materialInput, expectedMaterialsRevision: 1 };
    const prepared = await f.call(item.buyer, materials + '/preview', 'POST', edit);
    expect(prepared.statusCode, prepared.body).toBe(200);
    expect(prepared.json()).toMatchObject({ available: true });
    const acceptInput = command(delivered.json().lesson);
    expect((await f.call(item.mentor, `${item.lessonPath}/accept`, 'POST', acceptInput)).statusCode).toBe(403);
    const accepted = await f.call(item.buyer, `${item.lessonPath}/accept`, 'POST', acceptInput);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().lesson).toMatchObject({ status: 'completed', canAcceptSummary: false });
    expect((await f.call(item.buyer, materials)).json()).toMatchObject({
      canGrant: false, canRevoke: true, grants: [{ available: true, kind: 'recording' }],
    });
    expect((await f.call(item.buyer, materials + '/preview', 'POST', edit)).json())
      .toMatchObject({ available: false, reason: 'order_unavailable', previewFingerprint: null });
    expect((await f.call(item.buyer, materials + '/grants', 'POST', {
      ...edit, noticeVersion, previewFingerprint: prepared.json().previewFingerprint,
      clientKey: randomUUID(), consentConfirmed: true,
    })).statusCode).toBe(409);
    expect((await f.call(item.buyer, `${item.lessonPath}/accept`, 'POST', acceptInput)).json().replay).toBe(true);
    expect((await f.db.query(`SELECT a.kind,j.state FROM marketplace_payout_authorizations a
      JOIN marketplace_payout_jobs j USING(org_id,order_id) WHERE a.order_id=$1`, [item.order.id])).rows)
      .toEqual([{ kind: 'acceptance', state: 'queued' }]);
    await expect(f.db.query(`UPDATE marketplace_private_lessons SET summary='Outro texto',revision=revision+1 WHERE order_id=$1`,
      [item.order.id])).rejects.toMatchObject({ code: '23514' });
    const notices = await f.db.query(`SELECT kind,recipient_id FROM marketplace_private_lesson_outbox
      WHERE order_id=$1 AND kind<>'reminder' ORDER BY kind`, [item.order.id]);
    expect(notices.rows).toEqual([{ kind: 'summary_accepted', recipient_id: item.mentor.userId },
      { kind: 'summary_delivered', recipient_id: item.buyer.userId }]);
  });

  it('preserva relatos de ausência e contestação sem publicar resumo nem alterar o financeiro', async () => {
    const item = await checkout('in_person'), view = await item.pay();
    const placed = await f.call(item.mentor, `${item.lessonPath}/venue`, 'PUT', {
      ...command(view), venue: { kind: 'in_person', address: 'Local particular de ensaio' },
    });
    expect(placed.statusCode, placed.body).toBe(200);
    offsetMs = Date.parse(view.booking!.endsAt) - Date.now() + 60_000;
    const absence = await f.call(item.mentor, `${item.lessonPath}/attendance`, 'POST', {
      ...command(placed.json().lesson), claim: 'other_absent',
    });
    expect(absence.statusCode, absence.body).toBe(200);
    expect(absence.json().lesson).toMatchObject({ status: 'needs_operation', venue: null, canReportAttendance: false,
      operationalCase: { reason: 'absence_reported' } });
    const customerView = (await f.call(item.buyer, item.lessonPath)).json<PrivateLessonView>();
    expect(customerView.canReportAttendance).toBe(true);
    const disputed = await f.call(item.buyer, `${item.lessonPath}/attendance`, 'POST', { ...command(customerView), claim: 'held' });
    expect(disputed.statusCode, disputed.body).toBe(200);
    expect(disputed.json().lesson).toMatchObject({
      status: 'needs_operation', operationalCase: { reason: 'attendance_disputed', openedAt: customerView.operationalCase!.openedAt },
      attendance: { client: 'held', mentor: 'other_absent' }, canPublishSummary: false,
    });
    expect((await f.call(item.mentor, `${item.lessonPath}/summary`, 'POST', { ...command(disputed.json().lesson), ...summary })).statusCode).toBe(409);
    expect((await f.db.query('SELECT kind FROM marketplace_money_entries WHERE order_id=$1', [item.order.id])).rows).toEqual([{ kind: 'capture' }]);
  });

  it('remarcação bilateral troca a reserva sem divulgar o destino ou manter o lembrete anterior', async () => {
    const item = await checkout(), initial = await item.pay();
    const venue = { kind: 'online', url: privateUrl };
    const edited = await f.call(item.mentor, `${item.lessonPath}/venue`, 'PUT', { ...command(initial), venue });
    expect(edited.statusCode, edited.body).toBe(200);
    const startsAt = new Date(Date.parse(initial.booking!.startsAt) + oneDay).toISOString();
    const proposed = await f.call(item.buyer, `${item.orderPath}/booking/reschedule`, 'POST', {
      expectedBookingId: initial.booking!.id, startsAt, clientKey: randomUUID(),
    });
    expect(proposed.statusCode, proposed.body).toBe(200);
    const proposal = proposed.json<MarketplaceBookingView>().pendingReschedule!;
    expect((await f.call(item.buyer, item.lessonPath)).json()).toMatchObject({ venue, booking: { id: initial.booking!.id } });
    const accepted = await f.call(item.mentor, `${item.orderPath}/booking/reschedule/${proposal.id}/accept`, 'POST', { clientKey: randomUUID() });
    expect(accepted.statusCode, accepted.body).toBe(200);
    const newLesson = (await f.call(item.buyer, item.lessonPath)).json<PrivateLessonView>();
    expect(newLesson).toMatchObject({ booking: { startsAt, status: 'confirmed' }, venue: null, revision: edited.json().lesson.revision + 1 });
    expect(newLesson.booking!.id).not.toBe(initial.booking!.id);
    expect(newLesson.reminderAt).toBe(new Date(Date.parse(startsAt) - oneDay).toISOString());
    expect((await f.call(item.mentor, `${item.lessonPath}/venue`, 'PUT', {
      ...command(newLesson), expectedBookingId: initial.booking!.id, venue,
    })).statusCode).toBe(409);
    const reminders = (await f.db.query<{ booking_id: string; invalidated: boolean }>(`
      SELECT booking_id,invalidated_at IS NOT NULL AS invalidated FROM marketplace_private_lesson_outbox
      WHERE order_id=$1 AND kind='reminder' ORDER BY invalidated DESC`, [item.order.id])).rows;
    expect(reminders).toEqual([
      { booking_id: initial.booking!.id, invalidated: true }, { booking_id: initial.booking!.id, invalidated: true },
      { booking_id: newLesson.booking!.id, invalidated: false }, { booking_id: newLesson.booking!.id, invalidated: false },
    ]);
  });

  it('expurga conteúdo da aula realizada sem estornar a captura', async () => {
    const item = await checkout(), view = await item.pay(), held = await bothPresent(item, view);
    const delivered = await f.call(item.mentor, `${item.lessonPath}/summary`, 'POST', { ...command(held), ...summary });
    expect(delivered.statusCode, delivered.body).toBe(201);
    const scope = { orgId: item.mentor.orgId, userId: item.mentor.userId };
    const plan = await privacyPlan(f.db, f.storage, scope);
    await applyPrivacy(f.db, f.storage, scope, plan.fingerprint);
    expect((await f.call(item.buyer, item.lessonPath)).json()).toMatchObject({ status: 'removed', summary: null, venue: null });
    expect((await f.db.query('SELECT 1 FROM marketplace_private_lessons WHERE order_id=$1', [item.order.id])).rowCount).toBe(0);
    expect((await f.db.query('SELECT 1 FROM marketplace_private_lesson_outbox WHERE order_id=$1', [item.order.id])).rowCount).toBe(0);
    expect((await f.db.query('SELECT kind FROM marketplace_money_entries WHERE order_id=$1', [item.order.id])).rows).toEqual([{ kind: 'capture' }]);
  });
});
