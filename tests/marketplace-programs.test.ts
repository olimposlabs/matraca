import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CheckoutSource, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { MarketplaceSlotsView } from '../server/marketplace-calendar-contract.js';
import type { MarketplaceProgramCommandResult, MarketplaceProgramPlanPage, MarketplaceProgramView } from '../server/marketplace-program-contract.js';
import { completeOffer, createMentorOfferFixture } from './mentor-offer-fixture.js';
import { orders, ownOrders } from './marketplace-order-fixture.js';
import type { JourneyActor } from './client-journey-fixture.js';

const dayMs = 24 * 60 * 60 * 1000;
const command = (program: MarketplaceProgramView) => ({
  expectedRevision: program.revision, clientKey: randomUUID(),
});
const signedPlan = () => ({
  diagnosis: 'A abertura tem foco, mas ainda falta um exemplo forte.',
  objectives: ['Apresentar uma abertura clara.'],
  items: [
    { id: randomUUID(), kind: 'milestone', title: 'Preparar a mensagem central', description: '', required: true, dueOn: null },
    { id: randomUUID(), kind: 'task', title: 'Ensaiar a abertura', description: 'Pratique uma versão de trinta segundos.', required: true, dueOn: null },
  ],
});

describe('AV13: programa, plano assinado, atividade e aceite', () => {
  let f: Awaited<ReturnType<typeof createMentorOfferFixture>>;
  let fixed: number | null = null;
  beforeAll(async () => {
    f = await createMentorOfferFixture({
      marketplaceCheckoutFixture: { services: ['development_mentoring'], requireDevelopmentMentoringBooking: true },
      marketplaceClockFixture: { offsetMs: databaseNow => fixed === null ? 0 : fixed - databaseNow.getTime() },
    });
  });
  afterAll(async () => { await f?.close(); });

  async function setup() {
    fixed = null;
    const mentor = await f.approved();
    async function member(roles: string[]) {
      const user = await f.seedUser({ org: mentor, roles });
      return { ...user, cookie: await f.seedSession(user) };
    }
    const buyer = await member(['student']), otherMentor = await member(['mentor']);
    const operator = await f.actor('backoffice', ['operator']);
    const calendar = await f.call(mentor, '/api/marketplace/me/calendar', 'PUT', {
      expectedRevision: 0, timeZone: 'America/New_York', minNoticeMinutes: 0, bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
      weekly: Array.from({ length: 7 }, (_, index) => ({ weekday: index + 1, startMinute: 540, endMinute: 1020 })),
      exceptions: [],
    });
    expect(calendar.statusCode, calendar.body).toBe(200);
    const defaultDraft = completeOffer('development_mentoring');
    if (defaultDraft.serviceType !== 'development_mentoring') throw new Error('Oferta de teste inválida.');
    const draft = { ...defaultDraft, details: { ...defaultDraft.details, durationWeeks: 1, meetingCount: 1 } };
    const created = await f.create(mentor, draft);
    expect(created.statusCode, created.body).toBe(201);
    const published = await f.publish(mentor, created.json().offer);
    expect(published.statusCode, published.body).toBe(200);
    const offer = published.json().offer;
    const source: CheckoutSource = { kind: 'offer', offerId: offer.id, offerVersion: offer.published.version };
    const from = new Date(Date.now() + 3 * dayMs).toISOString().slice(0, 10);
    const slots = await f.call(buyer, ownOrders + '/slots', 'POST', { source, from, days: 1 });
    expect(slots.statusCode, slots.body).toBe(200);
    const [slot] = slots.json<MarketplaceSlotsView>().slots;
    const startsAt = slot.startsAt;
    const preview = await f.call(buyer, ownOrders + '/preview', 'POST', { source, startsAt });
    expect(preview.statusCode, preview.body).toBe(200);
    const placed = await f.call(buyer, ownOrders, 'POST', {
      source, startsAt, previewFingerprint: preview.json().previewFingerprint, clientKey: randomUUID(), termsConfirmed: true,
    });
    expect(placed.statusCode, placed.body).toBe(201);
    const { order } = placed.json<{ order: MarketplaceOrder }>();
    const orderPath = orders + '/' + order.id;
    const response = await f.call(buyer, orderPath + '/simulate-payment', 'POST', { eventId: randomUUID() });
    expect(response.statusCode, response.body).toBe(200);
    const paid = response.json<{ order: MarketplaceOrder }>().order;
    expect(paid).toMatchObject({ paymentStatus: 'approved', booking: { status: 'confirmed', startsAt } });
    const path = orderPath + '/program';
    async function get(actor: JourneyActor) {
      const response = await f.call(actor, path);
      expect(response.statusCode, response.body).toBe(200);
      return response.json<MarketplaceProgramView>();
    }
    async function send(actor: JourneyActor, destination: string, input: object, statusCode = 200) {
      const response = await f.call(actor, path + destination, 'POST', input);
      expect(response.statusCode, response.body).toBe(statusCode);
      return response.json<MarketplaceProgramCommandResult>();
    }
    return { path, orderPath, order: paid, startsAt, mentor, buyer, otherMentor, operator, get, send };
  }

  it('preserva a hora civil dos dias úteis quando o fuso muda de offset', async () => {
    const { rows } = await f.db.query<{ due: Date }>(`
      SELECT marketplace_program_business_due('2026-03-06T15:00:00Z','America/New_York',2) AS due`);
    expect(rows[0].due.toISOString()).toBe('2026-03-10T14:00:00.000Z');
  });

  it('mantém versões assinadas, progresso do titular e consumo de chave em concorrência', async () => {
    const item = await setup();
    const initial = await item.get(item.mentor);
    expect(initial).toMatchObject({
      status: 'scheduled', terms: { durationWeeks: 1, meetingCount: 1 }, startsAt: item.startsAt, canPublishPlan: true,
    });
    expect((await item.get(item.buyer)).canOpenCheckIn).toBe(false);
    expect((await f.call(item.otherMentor, item.path)).statusCode).toBe(404);
    expect((await f.call(item.operator, '/api/backoffice/marketplace/orders/' + item.order.id + '/program')).statusCode).toBe(404);
    const document = signedPlan();
    const optional = { id: randomUUID(), kind: 'task', title: 'Preparar um segundo exemplo', description: '', required: false, dueOn: null };
    const original = { ...document, items: [...document.items, optional] };
    await item.send(item.buyer, '/plan', { ...document, ...command(initial) }, 403);
    const input = { ...original, ...command(initial) };
    const published = await item.send(item.mentor, '/plan', input, 201);
    expect((await item.send(item.mentor, '/plan', input)).replay).toBe(true);
    expect(published.program.plan).toMatchObject({ version: 1, authorLabel: 'Pessoa profissional', diagnosis: document.diagnosis });
    const { rows } = await f.db.query<{ activity_started_at: Date }>(
      'SELECT activity_started_at FROM marketplace_development_programs WHERE order_id=$1', [item.order.id]);
    expect(rows[0].activity_started_at.getTime()).toBeLessThan(Date.parse(item.startsAt));

    const before = await item.get(item.buyer);
    const task = { itemId: document.items[1].id, status: 'in_progress', response: 'Testei duas estratégias.' };
    const commands = await Promise.all([
      f.call(item.buyer, item.path + '/progress', 'POST', { ...command(before), ...task }),
      f.call(item.buyer, item.path + '/progress', 'POST', { ...command(before), ...task, response: 'Fiz uma nova tentativa.' }),
    ]);
    expect(commands.map(response => response.statusCode).sort()).toEqual([200, 409]);
    const withProgress = await item.get(item.mentor);
    expect(withProgress.progress[0]).toMatchObject({ itemId: task.itemId, status: 'in_progress', planVersion: 1 });
    await item.send(item.mentor, '/progress', { ...command(withProgress), ...task }, 403);
    await item.send(item.mentor, '/plan', {
      ...command(withProgress), ...document,
      items: [document.items[0], { ...document.items[1], description: 'Alteração que perderia o vínculo.' }],
    }, 409);
    const revision = await item.send(item.mentor, '/plan', {
      ...command(withProgress), ...document, diagnosis: 'Versão revisada do diagnóstico.',
    }, 201);
    expect(revision.program.planHistory).toHaveLength(1);
    expect(revision.program.planHistory[0]).toMatchObject({ version: 1, diagnosis: document.diagnosis });
    expect(revision.program.progress[0]).toMatchObject({ itemId: task.itemId, planVersion: 1 });
    await item.send(item.mentor, '/plan', {
      ...command(revision.program), ...document, items: [...document.items, { ...optional, title: 'Outra definição' }],
    }, 409);
    const historyPath = item.path + '/plan/history';
    const page = await f.call(item.buyer, historyPath + '?pageSize=1');
    expect(page.statusCode, page.body).toBe(200);
    const { versions, nextBeforeVersion } = page.json<MarketplaceProgramPlanPage>();
    expect(versions.map(version => version.version)).toEqual([2]);
    expect(nextBeforeVersion).toBe(2);
    const older = await f.call(item.buyer, historyPath + '?beforeVersion=2&pageSize=1');
    expect(older.json()).toMatchObject({ versions: [{ version: 1, items: original.items }], nextBeforeVersion: null });
    expect((await f.call(item.otherMentor, historyPath)).statusCode).toBe(404);
    await expect(f.db.query("UPDATE marketplace_program_plan_versions SET document='{}' WHERE order_id=$1", [item.order.id]))
      .rejects.toMatchObject({ code: '23514' });
  });

  it('permite responder um check-in no fechamento e conserva a revisão final como histórico autorizado', async () => {
    const item = await setup();
    const initial = await item.get(item.mentor);
    const document = signedPlan();
    const signed = (await item.send(item.mentor, '/plan', { ...command(initial), ...document }, 201)).program;
    await item.send(item.buyer, '/check-ins', { ...command(signed), message: 'Ainda antes do início.' }, 409);

    const activeUntil = Date.parse(signed.activityEndsAt!);
    fixed = activeUntil - 2 * 60 * 60 * 1000;
    const checkInView = await item.get(item.buyer);
    expect(checkInView).toMatchObject({ status: 'active', checkInWeek: 1, checkInsRemaining: 1 });
    await item.send(item.buyer, '/check-ins', {
      ...command(checkInView), message: 'Este arquivo não faz parte do pedido.', grantId: randomUUID(),
    }, 422);
    const { id: recordingId } = await f.recording(item.buyer);
    const materialsPath = item.orderPath + '/materials';
    const proof = { resource: { kind: 'recording', recordingId }, expectedMaterialsRevision: 0 };
    const preview = await f.call(item.buyer, materialsPath + '/preview', 'POST', proof);
    expect(preview.statusCode, preview.body).toBe(200);
    const material = await f.call(item.buyer, materialsPath + '/grants', 'POST', {
      ...proof, previewFingerprint: preview.json().previewFingerprint, noticeVersion: preview.json().noticeVersion,
      clientKey: randomUUID(), consentConfirmed: true,
    });
    expect(material.statusCode, material.body).toBe(201);
    const grantId = material.json().materials.grants[0].id;
    const checked = (await item.send(item.buyer, '/check-ins', {
      ...command(checkInView), message: 'Pratiquei a abertura e quero revisar o exemplo.', grantId,
    }, 201)).program;
    expect(checked.checkIns[0].evidence).toEqual({ state: 'available', grantId });
    expect(checked.checkIns[0].responseDueAt).not.toBeNull();
    expect(Date.parse(checked.checkIns[0].responseDueAt)).toBeGreaterThan(activeUntil);
    await item.send(item.buyer, '/check-ins', { ...command(checked), message: 'Acima da cota.' }, 409);
    const revoked = await f.call(item.buyer, materialsPath + '/' + grantId + '/revoke', 'POST', {
      expectedMaterialsRevision: 1, clientKey: randomUUID(),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect((await item.get(item.mentor)).checkIns[0].evidence).toEqual({ state: 'unavailable', grantId: null });
    await expect(f.db.query('UPDATE marketplace_program_check_ins SET grant_id=NULL WHERE order_id=$1', [item.order.id]))
      .rejects.toMatchObject({ code: '23514' });
    await f.db.transaction(async client => {
      await client.query("SET LOCAL matraca.privacy_maintenance='on'");
      await client.query('DELETE FROM marketplace_material_access_events WHERE grant_id=$1', [grantId]);
      await client.query('DELETE FROM marketplace_material_commands WHERE grant_id=$1', [grantId]);
      await client.query('DELETE FROM marketplace_material_grants WHERE id=$1', [grantId]);
    });
    expect((await item.get(item.mentor)).checkIns[0].evidence).toEqual({ state: 'unavailable', grantId: null });
    let progress = await item.get(item.buyer);
    for (const task of document.items) {
      progress = (await item.send(item.buyer, '/progress', {
        ...command(progress), itemId: task.id, status: 'completed', response: 'Consegui demonstrar este passo.',
      })).program;
    }

    fixed = activeUntil;
    const closing = await item.get(item.mentor);
    expect(closing).toMatchObject({ status: 'closing', canReplyCheckIns: true, canPublishPlan: false, canPublishFinal: false });
    expect((await item.get(item.buyer)).canUpdateProgress).toBe(false);
    const final = { summary: 'A evolução ficou clara na segunda tentativa.', nextStep: 'Continue treinando novas aberturas.' };
    await item.send(item.mentor, '/final', { ...command(closing), ...final }, 409);
    const answered = (await item.send(item.mentor, '/check-ins/' + closing.checkIns[0].id + '/reply', {
      ...command(closing), message: 'Escolha apenas um exemplo para a abertura.',
    })).program;
    expect(answered.checkIns[0]).toMatchObject({ reply: { authorLabel: 'Pessoa profissional' }, canReply: false });
    expect(answered.canPublishFinal).toBe(false);
    // Calendar behavior has its own HTTP matrix. Supply bilateral attendance here for the final-acceptance invariant.
    await f.db.query(`UPDATE marketplace_program_meetings SET client_claim='held',client_reported_at=$2,
      mentor_claim='held',mentor_reported_at=$2,revision=revision+1,updated_at=$2 WHERE order_id=$1`,
    [item.order.id, new Date(activeUntil)]);
    const ready = await item.get(item.mentor);
    expect(ready.canPublishFinal).toBe(true);
    const delivered = (await item.send(item.mentor, '/final', { ...command(ready), ...final }, 201)).program;
    expect(delivered.final).toMatchObject({ version: 1, planVersion: 1, authorLabel: 'Pessoa profissional', ...final });
    fixed = Date.parse(delivered.closesAt!) + 1000;
    const customer = await item.get(item.buyer);
    expect(customer).toMatchObject({ status: 'awaiting_acceptance', canAcceptFinal: true, canOpenCheckIn: false });
    await item.send(item.buyer, '/accept', { ...command(customer), expectedFinalVersion: 2 }, 409);
    const acceptance = { ...command(customer), expectedFinalVersion: 1 };
    const accepted = (await item.send(item.buyer, '/accept', acceptance)).program;
    expect(accepted).toMatchObject({ status: 'completed', canAcceptFinal: false, canOpenCheckIn: false, final: delivered.final });
    expect((await item.send(item.buyer, '/accept', acceptance)).replay).toBe(true);
    expect((await f.db.query(`SELECT a.kind,j.state FROM marketplace_payout_authorizations a
      JOIN marketplace_payout_jobs j USING(org_id,order_id) WHERE a.order_id=$1`, [item.order.id])).rows)
      .toEqual([{ kind: 'acceptance', state: 'queued' }]);
    expect((await item.get(item.mentor)).plan?.diagnosis).toBe(document.diagnosis);
    expect((await f.db.query('SELECT 1 FROM practice_tasks WHERE org_id=$1', [item.buyer.orgId])).rowCount).toBe(0);
  });

  it('fecha as ações na data limite sem presumir entrega ou apagar o plano', async () => {
    const item = await setup();
    const initial = await item.get(item.mentor);
    const plan = signedPlan();
    const published = (await item.send(item.mentor, '/plan', { ...command(initial), ...plan }, 201)).program;
    fixed = Date.parse(published.closesAt!);
    const view = await item.get(item.mentor);
    expect(view).toMatchObject({
      status: 'expired', final: null, canPublishFinal: false, canPublishPlan: false,
      plan: { version: 1, diagnosis: plan.diagnosis },
    });
    await item.send(item.mentor, '/final', { ...command(view), summary: 'Revisão tardia.', nextStep: 'Pratique de novo.' }, 409);
  });
});
