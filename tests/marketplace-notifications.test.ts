import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MarketplaceBookingView } from '../server/marketplace-calendar-contract.js';
import type { MarketplaceNotificationPage } from '../server/marketplace-notification-contract.js';
import {
  marketplaceNotificationMailboxPaths, runMarketplaceNotificationJob,
} from '../server/marketplace-notification-worker.js';
import type { MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { MarketplaceProgramView } from '../server/marketplace-program-contract.js';
import type { MarketplaceProgramMeetingView } from '../server/marketplace-program-meetings-contract.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { createMarketplaceOrderFixture, orders } from './marketplace-order-fixture.js';

const notifications = '/api/marketplace/me/notifications';
const hour = 3_600_000;
const day = 24 * hour;

describe('AV14 marketplace notifications', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  let now: number | null;
  beforeEach(async () => {
    now = null;
    f = await createMarketplaceOrderFixture({
      services: ['human_review', 'private_lesson', 'development_mentoring'],
      requirePrivateLessonBooking: true, requireDevelopmentMentoringBooking: true,
    }, { offsetMs: databaseNow => (now ?? databaseNow.getTime()) - databaseNow.getTime() });
  });
  afterEach(async () => { await f?.close(); });

  async function inbox(actor: JourneyActor, query = '') {
    const response = await f.call(actor, notifications + query);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<MarketplaceNotificationPage>();
  }

  async function drain(storageRoot = f.storage.root) {
    for (let count = 0; count < 20; count++) {
      if (!await runMarketplaceNotificationJob(f.db, storageRoot, { clock: f.app.marketplaceCalendarClock })) return;
    }
    throw new Error('A fila sintética não estabilizou.');
  }

  async function pay(customer: JourneyActor, order: MarketplaceOrder) {
    const response = await f.call(customer, orders + '/' + order.id + '/simulate-payment', 'POST', { eventId: randomUUID() });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ order: MarketplaceOrder }>().order;
  }

  async function openCalendar(mentor: JourneyActor) {
    const response = await f.call(mentor, '/api/marketplace/me/calendar', 'PUT', {
      expectedRevision: 0, timeZone: 'UTC', exceptions: [], minNoticeMinutes: 0,
      bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
      weekly: Array.from({ length: 7 }, (_, index) => ({ weekday: index + 1, startMinute: 480, endMinute: 1080 })),
    });
    expect(response.statusCode, response.body).toBe(200);
  }

  async function order(customer: JourneyActor, mentor: JourneyActor, service: MarketplaceOrder['serviceType'], startsAt?: string) {
    const offer = await f.offer(mentor, service);
    return (await f.create(customer, { kind: 'offer', offerId: offer.id, offerVersion: offer.published!.version }, startsAt)).order;
  }

  async function expiredLease(actor: JourneyActor, attempts: number) {
    const { id } = (await inbox(actor)).notifications[0];
    await f.db.query(`UPDATE marketplace_notification_deliveries SET state='leased',attempts=$3,
      lease_token=$2,lease_until=clock_timestamp()-interval '1 day',available_at=clock_timestamp()-interval '1 day'
      WHERE event_id=$1`, [id, randomUUID(), attempts]);
    return { id, paths: marketplaceNotificationMailboxPaths(f.storage.root, { orgId: actor.orgId, id }) };
  }

  async function delivery(id: string) {
    return (await f.db.query<{ state: string; attempts: number; lease_token: string | null }>(`
      SELECT state,attempts,lease_token FROM marketplace_notification_deliveries WHERE event_id=$1`, [id])).rows[0];
  }

  it('limits inbox and read state to the recipient and recovers a published mailbox item without duplication', async () => {
    const { customer, mentor, stranger, operator } = await f.setup();
    const { proposal } = await f.selection(customer, mentor);
    const secret = 'Conteúdo da conversa privada do teste.';
    const command = { clientKey: randomUUID(), expectedProposalVersion: proposal.version, body: secret };
    const messagePath = '/api/marketplace/proposals/' + proposal.id + '/messages';
    const writes = await Promise.all([f.call(mentor, messagePath, 'POST', command), f.call(mentor, messagePath, 'POST', command)]);
    expect(writes.map(response => response.statusCode).sort(), writes.map(response => response.body).join('\n')).toEqual([200, 201]);

    const firstPage = await inbox(customer, '?side=client&pageSize=1');
    expect(firstPage).toMatchObject({
      unreadCount: 2, page: 1, pageSize: 1, hasMore: true,
      notifications: [{ kind: 'message_received', orderId: null, proposalId: proposal.id, readAt: null }],
    });
    expect(JSON.stringify(firstPage)).not.toContain(secret);
    expect((await inbox(mentor, '?side=mentor')).notifications.map(notice => notice.kind)).toEqual(['proposal_selected']);
    expect((await inbox(stranger)).notifications).toEqual([]);
    expect((await f.call(operator, notifications)).statusCode).toBe(403);
    const [notice] = firstPage.notifications;
    const readPath = notifications + '/' + notice.id + '/read';
    expect((await f.call(stranger, readPath, 'POST', {})).statusCode).toBe(404);
    const receipt = await f.call(customer, readPath, 'POST', {});
    expect(receipt.statusCode, receipt.body).toBe(200);
    expect((await f.call(customer, readPath, 'POST', {})).json()).toEqual(receipt.json());
    expect((await inbox(customer)).unreadCount).toBe(1);

    await Promise.all([drain(), drain()]);
    const [file] = marketplaceNotificationMailboxPaths(f.storage.root, { orgId: customer.orgId, id: notice.id });
    const original = await readFile(file, 'utf8');
    expect(JSON.parse(original)).toMatchObject({ id: notice.id, userId: customer.userId, kind: 'message_received' });
    expect(original).not.toContain(secret);
    expect(original).not.toContain(customer.cookie);
    await f.db.query(`UPDATE marketplace_notification_deliveries SET state='leased',attempts=1,
      lease_token=$2,lease_until=clock_timestamp()-interval '1 second',available_at=clock_timestamp()-interval '1 second'
      WHERE event_id=$1`, [notice.id, randomUUID()]);
    await drain();
    expect(await readFile(file, 'utf8')).toBe(original);
    expect((await readdir(join(f.root, 'mailbox', customer.orgId))).sort()).toEqual(
      (await f.db.query<{ id: string }>('SELECT id FROM marketplace_notification_events WHERE org_id=$1 ORDER BY id', [customer.orgId]))
        .rows.map(({ id }) => id + '.json'),
    );
  });

  it('suppresses optional reminders and retires a delivered reminder when the booking is replaced', async () => {
    const { customer, mentor } = await f.setup();
    await openCalendar(mentor);
    const start = new Date(Date.now() + 4 * day);
    start.setUTCHours(10, 0, 0, 0);
    const initial = await pay(customer, await order(customer, mentor, 'private_lesson', start.toISOString()));
    const path = orders + '/' + initial.id + '/booking';
    expect((await inbox(customer)).notifications.map(notice => notice.kind)).toEqual(['order_activated']);
    const preferences = await f.call(mentor, notifications + '/preferences', 'PUT', { optionalReminders: false });
    expect(preferences.json()).toEqual({ optionalReminders: false });
    now = start.getTime() - 12 * hour;
    await drain();
    const { notifications: [reminder, activation] } = await inbox(customer);
    expect(reminder).toMatchObject({ kind: 'lesson_reminder', availableAt: new Date(start.getTime() - day).toISOString() });
    expect(activation.kind).toBe('order_activated');
    expect(reminder.availableAt > reminder.createdAt).toBe(true);
    const [oldFile] = marketplaceNotificationMailboxPaths(f.storage.root, { orgId: customer.orgId, id: reminder.id });
    expect(JSON.parse(await readFile(oldFile, 'utf8'))).toMatchObject({ kind: 'lesson_reminder' });
    expect((await inbox(mentor)).notifications.map(notice => notice.kind)).toEqual(['order_activated']);

    const alternative = new Date(start.getTime() + day);
    const proposed = await f.call(customer, path + '/reschedule', 'POST', {
      clientKey: randomUUID(), expectedBookingId: initial.booking!.id, startsAt: alternative.toISOString(),
    });
    expect(proposed.statusCode, proposed.body).toBe(200);
    const proposalId = proposed.json<MarketplaceBookingView>().pendingReschedule!.id;
    expect((await inbox(customer)).notifications.map(notice => notice.id)).toContain(reminder.id);
    const accepted = await f.call(mentor, path + '/reschedule/' + proposalId + '/accept', 'POST', { clientKey: randomUUID() });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect((await inbox(customer)).notifications.some(notice => notice.kind === 'lesson_reminder')).toBe(false);
    await drain();
    await expect(readFile(oldFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    now = alternative.getTime() - 12 * hour;
    await drain();
    expect((await inbox(customer)).notifications.filter(notice => notice.kind === 'lesson_reminder')).toHaveLength(1);
    expect((await inbox(mentor)).notifications.some(notice => notice.kind === 'lesson_reminder')).toBe(false);
  });

  it('backs off local delivery failures, abandons after four attempts and keeps in-app notices', async () => {
    const { customer, mentor } = await f.setup();
    await pay(customer, await order(customer, mentor, 'human_review'));
    const blocked = join(f.root, 'blocked-mailbox');
    await writeFile(blocked, '');
    const brokenStorage = join(blocked, 'objects');
    const start = Date.now() + 100;
    for (const delay of [0, 1100, 3300, 7700]) {
      now = start + delay;
      await drain(brokenStorage);
    }
    const jobs = await f.db.query('SELECT state,attempts,lease_token FROM marketplace_notification_deliveries ORDER BY event_id');
    expect(jobs.rows).toEqual(Array.from({ length: 2 }, () => ({ state: 'failed', attempts: 4, lease_token: null })));
    now = start + 7700 + day;
    expect(await runMarketplaceNotificationJob(f.db, f.storage.root, { clock: f.app.marketplaceCalendarClock })).toBe(false);
    expect((await inbox(customer)).notifications).toMatchObject([{ kind: 'order_activated' }]);
  });

  it('removes both unfinished mailbox files when the fourth lease expires', async () => {
    const { customer, mentor } = await f.setup();
    await pay(customer, await order(customer, mentor, 'human_review'));
    const { id, paths } = await expiredLease(customer, 4);
    await mkdir(dirname(paths[0]), { recursive: true, mode: 0o700 });
    await Promise.all(paths.map(path => writeFile(path, JSON.stringify({ id }), { mode: 0o600 })));

    await drain();

    expect(await delivery(id)).toEqual({ state: 'failed', attempts: 4, lease_token: null });
    for (const path of paths) await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const [other] = (await inbox(mentor)).notifications;
    expect(await delivery(other.id)).toMatchObject({ state: 'delivered', attempts: 1 });
  });

  it('defers a failed mailbox cleanup without retrying publication or starving another event', async () => {
    const { customer, mentor } = await f.setup();
    await pay(customer, await order(customer, mentor, 'human_review'));
    const { id, paths: [file, pending] } = await expiredLease(customer, 4);
    await mkdir(file, { recursive: true, mode: 0o700 });
    await writeFile(pending, JSON.stringify({ id }), { mode: 0o600 });
    const start = Date.now() + 100;
    now = start;

    await drain();

    expect(await delivery(id)).toMatchObject({ state: 'leased', attempts: 4 });
    await expect(readFile(pending, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const [other] = (await inbox(mentor)).notifications;
    expect(await delivery(other.id)).toMatchObject({ state: 'delivered', attempts: 1 });
    await rm(file, { recursive: true });
    now = start + 61_000;
    await drain();
    expect(await delivery(id)).toEqual({ state: 'failed', attempts: 4, lease_token: null });
    await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cleans a file published before the fourth attempt rolls back its final status', async () => {
    const { customer, mentor } = await f.setup();
    await pay(customer, await order(customer, mentor, 'human_review'));
    const { id, paths } = await expiredLease(customer, 3);
    await f.db.query(`CREATE FUNCTION reject_fourth_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.state='delivered' AND NEW.attempts=4 THEN RAISE EXCEPTION 'synthetic failure after mailbox publication'; END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER reject_fourth_delivery BEFORE UPDATE ON marketplace_notification_deliveries
        FOR EACH ROW EXECUTE FUNCTION reject_fourth_delivery()`);

    await drain();

    expect(await delivery(id)).toEqual({ state: 'failed', attempts: 4, lease_token: null });
    for (const path of paths) await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const [other] = (await inbox(mentor)).notifications;
    expect(await delivery(other.id)).toMatchObject({ state: 'delivered', attempts: 1 });
  });

  it('projects confirmed mentoring meetings and each signed program transition to the right participant', async () => {
    const { customer, mentor } = await f.setup();
    await openCalendar(mentor);
    const start = new Date(Date.now() + 4 * day);
    start.setUTCHours(10, 0, 0, 0);
    const booked = await pay(customer, await order(customer, mentor, 'development_mentoring', start.toISOString()));
    const path = orders + '/' + booked.id + '/program';
    const meetingPath = (number: number) => path + '/meetings/' + number;
    const program = async (actor: JourneyActor) => {
      const response = await f.call(actor, path);
      expect(response.statusCode, response.body).toBe(200);
      return response.json<MarketplaceProgramView>();
    };
    const meeting = async (actor: JourneyActor, number: number) => {
      const response = await f.call(actor, meetingPath(number) + '/booking');
      expect(response.statusCode, response.body).toBe(200);
      return response.json<MarketplaceProgramMeetingView>();
    };
    async function postProgram(actor: JourneyActor, action: string, input: object, expectedStatus = 200) {
      const response = await f.call(actor, path + action, 'POST', {
        ...input, clientKey: randomUUID(), expectedRevision: (await program(actor)).revision,
      });
      expect(response.statusCode, response.body).toBe(expectedStatus);
    }
    const secondStart = new Date(start.getTime() + day);
    const second = await f.call(customer, meetingPath(2) + '/booking', 'POST', {
      clientKey: randomUUID(), expectedRevision: (await meeting(customer, 2)).revision, startsAt: secondStart.toISOString(),
    });
    expect(second.statusCode, second.body).toBe(201);
    const reminderCounts = await f.db.query('SELECT booking_id,count(*)::int FROM marketplace_notification_events'
      + " WHERE order_id=$1 AND kind='program_meeting_reminder' GROUP BY booking_id", [booked.id]);
    expect(reminderCounts.rows).toEqual(expect.arrayContaining([
      { booking_id: booked.booking!.id, count: 2 }, { booking_id: second.json().booking.id, count: 2 },
    ]));

    const items = [
      { id: randomUUID(), kind: 'milestone', title: 'Preparar a fala', description: '', dueOn: null, required: true },
      { id: randomUUID(), kind: 'task', title: 'Treinar a abertura', description: '', dueOn: null, required: true },
    ];
    await postProgram(mentor, '/plan', {
      diagnosis: 'Diagnóstico confidencial de teste.', objectives: ['Falar com clareza'], items,
    }, 201);
    now = start.getTime() + hour;
    await postProgram(customer, '/check-ins', { message: 'Texto privado do check-in de mentoria.' }, 201);
    const checkIn = (await program(mentor)).checkIns[0];
    await postProgram(mentor, '/check-ins/' + checkIn.id + '/reply', { message: 'Resposta privada de teste.' });
    for (const item of items) await postProgram(customer, '/progress', { itemId: item.id, status: 'completed', response: '' });

    now = secondStart.getTime() + 3 * hour;
    for (const number of [1, 2]) {
      for (const actor of [customer, mentor]) {
        const view = await meeting(actor, number);
        const response = await f.call(actor, meetingPath(number) + '/attendance', 'POST', {
          expectedBookingId: view.booking!.id, expectedRevision: view.revision, clientKey: randomUUID(), claim: 'held',
        });
        expect(response.statusCode, response.body).toBe(200);
      }
    }
    now = Date.parse((await program(mentor)).activityEndsAt!) + 1000;
    await postProgram(mentor, '/final', { summary: 'Revisão confidencial.', nextStep: 'Praticar novamente.' }, 201);
    await postProgram(customer, '/accept', { expectedFinalVersion: 1 });

    const clientKinds = (await inbox(customer)).notifications.map(notice => notice.kind).sort();
    expect(clientKinds).toEqual(['order_activated', 'program_check_in_reply', 'program_final_published', 'program_plan_published']);
    const mentorKinds = (await inbox(mentor)).notifications.map(notice => notice.kind).sort();
    expect(mentorKinds).toEqual(['order_activated', 'program_check_in', 'program_final_accepted']);
  });

  it('erases mailbox files addressed to either participant before retaining the settled receipt', async () => {
    const { customer, mentor } = await f.setup();
    const paid = await pay(customer, await order(customer, mentor, 'human_review'));
    await drain();
    const references = [
      { actor: customer, item: (await inbox(customer)).notifications[0] },
      { actor: mentor, item: (await inbox(mentor)).notifications[0] },
    ];
    const files: string[] = [];
    for (const { actor, item } of references) {
      const [file, pending] = marketplaceNotificationMailboxPaths(f.storage.root, { orgId: actor.orgId, id: item.id });
      const published = await readFile(file, 'utf8');
      await writeFile(pending, published);
      files.push(file, pending);
    }
    const scope = { orgId: mentor.orgId, userId: mentor.userId };
    const plan = await privacyPlan(f.db, f.storage, scope);
    await applyPrivacy(f.db, f.storage, scope, plan.fingerprint);
    for (const file of files) await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await inbox(customer)).notifications).toEqual([]);
    expect(await runMarketplaceNotificationJob(f.db, f.storage.root)).toBe(false);
    const response = await f.call(customer, orders + '/' + paid.id);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().order).toMatchObject({ id: paid.id, documentState: 'removed' });
    const money = await f.db.query('SELECT kind FROM marketplace_money_entries WHERE order_id=$1', [paid.id]);
    expect(money.rows).toContainEqual({ kind: 'capture' });
  });
});
