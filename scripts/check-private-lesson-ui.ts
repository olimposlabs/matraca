import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import type { HTTPMethods } from 'fastify';
import type { MarketplaceBookingView, MarketplaceCalendarView, MarketplaceSlotsView } from '../server/marketplace-calendar-contract.js';
import type { CheckoutPreview, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { MarketplaceProposal, ProposalPreview } from '../server/marketplace-proposals.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import type { PrivateLessonView } from '../server/marketplace-private-lesson-contract.js';
import { newOfferDraft } from '../server/mentor-offer-schema.js';
import type { OfferPreview, OwnOffer } from '../server/mentor-offers.js';
import type { MentorProfileView, ProfessionalProfile } from '../server/mentor-profiles.js';
import { createPasswordFixture, passwordHeaders, testPassword, type PasswordUser } from '../tests/password-identity-fixture.js';

const port = 3030;
const host = 'av03-matraca.localhost';
const backoffice = 'av03-backoffice.localhost';
const base = 'http://' + host + ':' + port;
const orders = '/api/marketplace/me/orders';
const timeZone = 'America/Sao_Paulo';
const artifact = resolve('.data/av12-private-lesson-results.json');
const previousPort = process.env.APP_PUBLIC_PORT;
const checks: string[] = [];
const pageErrors: string[] = [];
let offsetMs = 0;
let step = 'Preparar ambiente sintético';
let browser: Browser | undefined;
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined;
const redact = (value: string) => value.replaceAll(testPassword, '[REDACTED]').replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
const weekdayLabels = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
const civilFormatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });

function civilDate(at: Date, addDays = 0) {
  const parts = civilFormatter.formatToParts(at);
  const value = ['year', 'month', 'day'].map((key) => parts.find((part) => part.type === key)?.value).join('-');
  const date = new Date(value + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + addDays);
  return date.toISOString().slice(0, 10);
}

function detailPath(order: MarketplaceOrder) {
  return '/api/marketplace/orders/' + order.id;
}

try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({
    host, marketplaceClockFixture: { offsetMs: () => offsetMs },
  });
  const { app, db, org } = fixture;
  const central = await fixture.tenant('backoffice', backoffice);
  const customer = await fixture.seedUser({ password: testPassword });
  const competitor = await fixture.seedUser({ password: testPassword });
  const mentor = await fixture.seedUser({ roles: ['mentor'], password: testPassword });
  const operator = await fixture.seedUser({ org: central, roles: ['operator'], password: testPassword });
  const sessions = new Map<string, string>();
  for (const user of [customer, competitor, mentor, operator]) sessions.set(user.userId, await fixture.seedSession(user));

  async function call(actor: PasswordUser, path: string, method: HTTPMethods = 'GET', payload?: object, status = 200) {
    const response = await app.inject({ method, url: path, headers: passwordHeaders(actor, sessions.get(actor.userId)), payload });
    assert.equal(response.statusCode, status, method + ' ' + path + ' retornou ' + response.statusCode + ' ' + redact(response.body));
    return response;
  }

  const professional: ProfessionalProfile = {
    displayName: 'Mentor de agenda AV12',
    bio: 'Ajudo pessoas a organizar apresentações e praticar a comunicação com foco em uma situação real.',
    specialties: ['Apresentações'], languages: ['Português'],
    declaredExperience: 'Perfil sintético para roteiro local.',
    formats: ['online', 'in_person'], serviceCapabilities: ['private_lesson'],
  };
  await db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [org.orgId, mentor.userId]);
  const profilePath = '/api/marketplace/me/mentor-profile';
  const profile = (await call(mentor, profilePath, 'PUT', {
    expectedRevision: 0, draft: professional, avatarAssetId: null, proofAssetIds: [],
  })).json<MentorProfileView>();
  const submitted = (await call(mentor, profilePath + '/submit', 'POST', {
    expectedRevision: profile.profile.revision, expectedApplicationRevision: profile.application.revision,
  })).json<MentorProfileView>();
  await call(operator, '/api/backoffice/marketplace/mentor-profiles/' + mentor.userId + '/decisions', 'POST', {
    expectedRevision: submitted.profile.revision, expectedApplicationRevision: submitted.application.revision,
    action: 'approve', reason: 'Aprovação para aula sintética.',
  });

  const draft = {
    ...newOfferDraft('private_lesson'), format: 'online' as const, title: 'Aula particular de apresentação',
    description: 'Encontro individual para praticar uma apresentação e combinar um próximo passo de oratória.',
    objectives: ['Praticar uma apresentação clara'], included: ['Encontro individual e resumo'],
    requiredInputs: ['Uma situação para praticar'], language: 'Português', priceCents: 12500, capacity: 3,
  };
  const offer = (await call(mentor, '/api/marketplace/me/offers', 'POST', { clientKey: randomUUID(), draft }, 201)).json<{ offer: OwnOffer }>().offer;
  const offerPath = '/api/marketplace/me/offers/' + offer.id;
  const offerPreview = (await call(mentor, offerPath + '/preview')).json<OfferPreview>();
  await call(mentor, offerPath + '/publish', 'POST', {
    expectedRevision: offer.revision, policyVersion: offerPreview.policyVersion,
  });

  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({
    channel: 'chromium', headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'],
  });
  async function action(page: Page, path: string, method: HTTPMethods, label: string, status = 200) {
    step = method + ' ' + path;
    const result = page.waitForResponse((response) =>
      new URL(response.url()).pathname === path && response.request().method() === method);
    await page.getByRole('button', { name: label, exact: true }).click();
    const response = await result;
    if (response.status() !== status) {
      const body = await response.text().catch(() => '');
      assert.equal(response.status(), status, method + ' ' + path + ' ' + redact(body));
    }
    return response;
  }
  async function signedPage(user: PasswordUser, destination: string) {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.on('pageerror', (error) => pageErrors.push(redact(error.message)));
    const origin = 'http://' + user.host + ':' + port;
    await page.goto(origin + '/login');
    await page.getByLabel('Seu e-mail', { exact: true }).fill(user.email);
    await page.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await action(page, '/api/auth/login', 'POST', 'Entrar');
    await expect(page).toHaveURL(origin + destination);
    const session = await page.request.get(origin + '/api/auth/session');
    assert.equal(session.status(), 200);
    assert.equal((await session.json()).user.id, user.userId);
    return page;
  }
  const mentorPage = await signedPage(mentor, '/mentor');
  const page = await signedPage(customer, '/app/today');
  const competitorPage = await signedPage(competitor, '/app/today');
  const home = await signedPage(operator, '/backoffice');
  const now = (await db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
  const firstDate = civilDate(now, 2);
  const secondDate = civilDate(now, 3);
  const closedDate = civilDate(now, 9);

  step = 'Configurar disponibilidade semanal e fechar uma data';
  await mentorPage.getByRole('navigation', { name: 'Navegação do mentor' })
    .getByRole('link', { name: 'Disponibilidade', exact: true }).click();
  await expect(mentorPage.getByRole('heading', { name: 'Disponibilidade', exact: true })).toBeVisible();
  await mentorPage.getByLabel('Fuso horário', { exact: true }).fill(timeZone);
  await mentorPage.getByLabel('Antecedência mínima em minutos', { exact: true }).fill('60');
  await mentorPage.getByLabel('Intervalo antes da aula em minutos', { exact: true }).fill('10');
  await mentorPage.getByLabel('Intervalo depois da aula em minutos', { exact: true }).fill('15');
  for (const date of [firstDate, secondDate]) {
    const label = weekdayLabels[new Date(date + 'T12:00:00Z').getUTCDay()];
    await mentorPage.getByRole('button', { name: 'Adicionar horário · ' + label, exact: true }).click();
    await mentorPage.getByLabel('Início · ' + label + ' · 1', { exact: true }).fill('09:00');
    await mentorPage.getByLabel('Fim · ' + label + ' · 1', { exact: true }).fill('13:00');
  }
  await mentorPage.getByRole('button', { name: 'Adicionar exceção', exact: true }).click();
  await mentorPage.getByLabel('Data da exceção 1', { exact: true }).fill(closedDate);
  await action(mentorPage, '/api/marketplace/me/calendar', 'PUT', 'Salvar disponibilidade');
  await expect(mentorPage.getByText('Disponibilidade salva.', { exact: true })).toBeVisible();
  const calendar = (await call(mentor, '/api/marketplace/me/calendar')).json<MarketplaceCalendarView>();
  assert.deepEqual(calendar.exceptions, [{ date: closedDate, windows: [] }]);
  assert.equal(calendar.weekly.length, 2);
  assert.equal(calendar.bufferAfterMinutes, 15);
  checks.push('mentor_calendar_weekly_exception_buffers_notice');

  const source = { kind: 'offer', offerId: offer.id, offerVersion: 1 };
  const closed = (await call(customer, orders + '/slots', 'POST', { source, from: closedDate, days: 1 })).json<MarketplaceSlotsView>();
  assert.deepEqual(closed.slots, []);
  const open = (await call(customer, orders + '/slots', 'POST', { source })).json<MarketplaceSlotsView>();
  assert.ok(open.slots.some((slot) => civilDate(new Date(slot.startsAt)) === firstDate));
  assert.ok(open.slots.some((slot) => civilDate(new Date(slot.startsAt)) === secondDate));
  const gate = (await call(customer, '/api/marketplace/capabilities')).json().services;
  assert.deepEqual(gate, { private_lesson: true, human_review: true, development_mentoring: false });

  async function openOfferCheckout(tab: Page) {
    const response = tab.waitForResponse((response) => new URL(response.url()).pathname === '/api/marketplace/offers/' + offer.id);
    assert.equal((await tab.goto(base + '/offers/' + offer.id))?.status(), 200);
    assert.equal((await response).status(), 200);
    const slots = tab.waitForResponse((response) =>
      new URL(response.url()).pathname === orders + '/slots' && response.request().method() === 'POST');
    await tab.getByRole('link', { name: 'Revisar contratação', exact: true }).click();
    await expect(tab.getByRole('heading', { name: 'Confira a contratação do serviço', exact: true })).toBeFocused();
    const initialSlots = await slots;
    const body = await initialSlots.text();
    assert.equal(initialSlots.status(), 200, redact(body));
    const view = JSON.parse(body) as MarketplaceSlotsView;
    assert.ok(view.slots.some((slot) => civilDate(new Date(slot.startsAt)) === firstDate));
  }

  async function chooseSlot(tab: Page, day: string, exact?: string) {
    await tab.getByLabel('Dia do encontro', { exact: true }).selectOption(day);
    const choices = tab.locator('.booking-slot-list .booking-slot-option');
    const choice = exact ? choices.filter({
      has: tab.locator('time:first-of-type[datetime="' + exact + '"]'),
    }).first() : choices.first();
    const reviewed = tab.waitForResponse((response) =>
      new URL(response.url()).pathname === orders + '/preview' && !!response.request().postDataJSON()?.startsAt);
    await choice.getByRole('radio').check();
    const response = await reviewed;
    assert.equal(response.status(), 200);
    const quote = await response.json() as CheckoutPreview;
    assert.ok(quote.bookingSlot);
    assert.equal(quote.bookingSlot.timeZone, timeZone);
    return quote.bookingSlot;
  }

  async function confirmTerms(tab: Page) {
    await tab.getByLabel('Conferi o mentor, o escopo, o valor e as condições desta versão', { exact: true }).check();
  }

  async function createOrder(tab: Page) {
    await confirmTerms(tab);
    const result = await action(tab, orders, 'POST', 'Criar pedido simulado', 201);
    const { order } = await result.json() as { order: MarketplaceOrder };
    await expect(tab).toHaveURL(base + '/app/services/' + order.id);
    return order;
  }

  async function pay(tab: Page, order: MarketplaceOrder) {
    const result = await action(tab, detailPath(order) + '/simulate-payment', 'POST', 'Simular pagamento');
    const { order: paid } = await result.json() as { order: MarketplaceOrder };
    assert.equal(paid.paymentStatus, 'approved');
    assert.equal(paid.booking?.status, 'confirmed');
    await expect(tab.getByText('Aula agendada.', { exact: true })).toBeVisible();
    return paid;
  }

  step = 'Oferta com seleção obrigatória e disputa do mesmo horário';
  await openOfferCheckout(page);
  await expect(page.getByRole('button', { name: 'Criar pedido simulado', exact: true })).toBeDisabled();
  await expect(page.locator('.offer-document')).toContainText('pelo menos 24 horas');
  await expect(page.locator('.offer-document')).toContainText('Cancelamento pelo mentor permite reembolso simulado integral');
  const selected = await chooseSlot(page, firstDate);
  await openOfferCheckout(competitorPage);
  await chooseSlot(competitorPage, firstDate, selected.startsAt);
  await confirmTerms(competitorPage);
  const pending = await createOrder(page);
  assert.equal(pending.booking?.status, 'held');
  assert.equal(pending.booking.startsAt, selected.startsAt);
  assert.ok(pending.booking.holdExpiresAt);
  assert.ok(Date.parse(pending.booking.holdExpiresAt) - Date.parse(pending.serverNow) <= 15 * 60_000);
  await expect(page.locator('.service-order-status')).toContainText('Horário reservado temporariamente');
  await action(competitorPage, orders, 'POST', 'Criar pedido simulado', 409);
  await expect(competitorPage.getByRole('alert')).toContainText(/horário|condições/u);
  await expect(competitorPage.getByRole('button', { name: 'Criar pedido simulado', exact: true })).toBeDisabled();
  const direct = await pay(page, pending);
  checks.push('offer_slot_bound_to_preview_hold_and_payment', 'competing_checkout_cannot_double_book');

  async function openMentorLesson(order: MarketplaceOrder) {
    await mentorPage.goto(base + '/mentor/services/' + order.id);
    await expect(mentorPage.getByRole('heading', { name: 'Aula particular', exact: true })).toBeVisible();
  }
  async function setOnlineRoom(order: MarketplaceOrder, url: string) {
    await mentorPage.getByLabel('Link HTTPS da aula', { exact: true }).fill(url);
    await action(mentorPage, detailPath(order) + '/lesson/venue', 'PUT', 'Salvar dados do encontro');
  }

  step = 'Acesso ao local privado e remarcação bilateral';
  await openMentorLesson(direct);
  const originalRoom = 'https://example.test/aula-av12-original';
  const draftRoom = 'https://example.test/aula-av12-rascunho';
  const venueInput = mentorPage.getByLabel('Link HTTPS da aula', { exact: true });
  const venuePath = detailPath(direct) + '/lesson/venue';
  await venueInput.fill(draftRoom);
  const existingLesson = (await call(mentor, detailPath(direct) + '/lesson')).json<PrivateLessonView>();
  await call(mentor, venuePath, 'PUT', {
    expectedRevision: existingLesson.revision, expectedBookingId: existingLesson.booking?.id,
    clientKey: randomUUID(), venue: { kind: 'online', url: originalRoom },
  });
  await mentorPage.bringToFront();
  await mentorPage.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(mentorPage.getByRole('link', { name: 'Abrir link privado do encontro', exact: true })).toHaveAttribute('href', originalRoom);
  await expect(venueInput).toHaveValue(draftRoom);
  await action(mentorPage, venuePath, 'PUT', 'Salvar dados do encontro', 409);
  await mentorPage.getByRole('button', { name: 'Recarregar e descartar esta edição', exact: true }).click();
  await expect(venueInput).toHaveValue(originalRoom);
  checks.push('concurrent_venue_update_keeps_the_draft_and_rejects_the_stale_write');
  await page.getByRole('button', { name: 'Atualizar aula', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Abrir link privado do encontro', exact: true })).toHaveAttribute('href', originalRoom);
  await call(competitor, detailPath(direct) + '/lesson', 'GET', undefined, 404);
  const operatorProjection = await call(operator, '/api/backoffice/marketplace/orders/' + direct.id);
  assert.equal(operatorProjection.body.includes(originalRoom), false);
  await page.getByRole('button', { name: 'Propor novo horário', exact: true }).click();
  await page.getByLabel('Dia do encontro', { exact: true }).selectOption(secondDate);
  await page.locator('.booking-slot-list').getByRole('radio').first().check();
  const rescheduling = (await (await action(page, detailPath(direct) + '/booking/reschedule', 'POST', 'Enviar proposta de horário')).json()) as MarketplaceBookingView;
  assert.equal(rescheduling.booking?.id, direct.booking?.id);
  assert.ok(rescheduling.pendingReschedule);
  await expect(page.getByRole('button', { name: 'Aceitar novo horário', exact: true })).toHaveCount(0);
  await expect(page.getByText(/O horário original segue confirmado até o aceite/u)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Abrir link privado do encontro', exact: true })).toHaveAttribute('href', originalRoom);
  await mentorPage.getByRole('button', { name: 'Atualizar remarcação', exact: true }).click();
  const rematched = (await (await action(mentorPage, detailPath(direct) + '/booking/reschedule/' +
    rescheduling.pendingReschedule.id + '/accept', 'POST', 'Aceitar novo horário')).json()) as MarketplaceBookingView;
  assert.ok(rematched.booking);
  assert.notEqual(rematched.booking.id, direct.booking?.id);
  assert.equal(rematched.booking.startsAt, rescheduling.pendingReschedule.startsAt);
  const refreshedLesson = page.waitForResponse(async (response) => {
    if (new URL(response.url()).pathname !== detailPath(direct) + '/lesson'
      || response.request().method() !== 'GET' || !response.ok()) return false;
    const lesson = await response.json().catch(() => null) as PrivateLessonView | null;
    return lesson?.booking?.id === rematched.booking?.id;
  });
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const refreshed = await refreshedLesson;
  assert.equal(refreshed.status(), 200);
  await expect(page.locator('.booking-panel time').first()).toHaveAttribute('datetime', rematched.booking.startsAt);
  await expect(page.locator('.service-order-status time').first()).toHaveAttribute('datetime', rematched.booking.startsAt);
  await expect(page.getByRole('link', { name: 'Abrir link privado do encontro', exact: true })).toHaveCount(0);
  await setOnlineRoom(direct, 'https://example.test/aula-av12-remarcada');
  checks.push('private_venue_and_bilateral_reschedule_changes_booking_and_venue');

  function advanceAfter(endsAt: string) {
    offsetMs = Date.parse(endsAt) - Date.now() + 60_000;
  }

  async function recordAttendance(tab: Page, order: MarketplaceOrder, claim: string) {
    await tab.getByRole('radio', { name: claim, exact: true }).check();
    const result = await action(tab, detailPath(order) + '/lesson/attendance', 'POST', 'Registrar declaração');
    return (await result.json()).lesson as PrivateLessonView;
  }

  async function completeLesson(order: MarketplaceOrder, endsAt: string) {
    advanceAfter(endsAt);
    await page.reload();
    await openMentorLesson(order);
    await expect(page.getByText('Aguardando as declarações de presença.', { exact: true })).toBeVisible();
    await expect(mentorPage.getByRole('button', { name: 'Entregar resumo', exact: true })).toHaveCount(0);
    await recordAttendance(page, order, 'A aula aconteceu');
    await mentorPage.getByRole('button', { name: 'Atualizar aula', exact: true }).click();
    await recordAttendance(mentorPage, order, 'A aula aconteceu');
    await mentorPage.getByLabel('Resumo da aula', { exact: true }).fill('Praticamos uma abertura curta e clara.');
    await mentorPage.getByLabel('Próximo passo', { exact: true }).fill('Preparar duas frases para a próxima tentativa.');
    await action(mentorPage, detailPath(order) + '/lesson/summary', 'POST', 'Entregar resumo', 201);
    await page.getByRole('button', { name: 'Atualizar aula', exact: true }).click();
    await expect(page.getByText('Por Mentor de agenda AV12,', { exact: false })).toBeVisible();
    await action(page, detailPath(order) + '/lesson/accept', 'POST', 'Aceitar resumo da aula');
    await expect(page.getByText('Resumo aceito.', { exact: true })).toBeVisible();
    offsetMs = 0;
  }

  await completeLesson(direct, rematched.booking.endsAt);
  checks.push('offer_attendance_signed_summary_and_explicit_acceptance');

  async function openProposalCheckout(title: string) {
    const requests = '/api/marketplace/me/requests';
    const created = (await call(customer, requests, 'POST', {
      clientKey: randomUUID(),
      draft: {
        ...newRequestDraft('private_lesson'), title,
        objective: 'Quero praticar a abertura de uma apresentação e preparar minha próxima tentativa.',
        language: 'Português', format: 'in_person',
        availability: [{ weekday: new Date(firstDate + 'T12:00:00Z').getUTCDay(), period: 'morning' }],
      },
    }, 201)).json<OwnRequest>();
    const request = (await call(customer, requests + '/' + created.id + '/publish', 'POST', {
      expectedRevision: created.revision, previewConfirmed: true,
    })).json<OwnRequest>();
    const path = '/api/marketplace/requests/' + request.id + '/proposals';
    const proposalInput = {
      expectedRequestVersion: request.published!.version, draft: { ...draft, format: 'in_person' }, validForHours: 12,
    };
    const preview = (await call(mentor, path + '/preview', 'POST', proposalInput)).json<ProposalPreview>();
    const { proposal } = (await call(mentor, path, 'POST', {
      ...proposalInput, clientKey: randomUUID(), policyVersion: preview.policyVersion,
    }, 201)).json<{ proposal: MarketplaceProposal }>();
    await call(customer, requests + '/' + request.id + '/select', 'POST', {
      clientKey: randomUUID(), expectedRequestRevision: request.revision, proposalId: proposal.id,
      expectedProposalRevision: proposal.revision, proposalVersion: proposal.version,
    });
    await page.goto(base + '/app/proposals/' + proposal.id);
    await page.getByRole('link', { name: 'Revisar contratação', exact: true }).click();
  }

  step = 'Proposta com reserva e aula presencial';
  await openProposalCheckout('Aula para preparar uma apresentação');
  await chooseSlot(page, firstDate);
  const viaProposal = await pay(page, await createOrder(page));
  assert.equal(viaProposal.source.kind, 'selection');
  assert.ok(viaProposal.booking);
  await openMentorLesson(viaProposal);
  await mentorPage.getByLabel('Local da aula', { exact: true }).fill('Sala de teste, endereço sintético.');
  await action(mentorPage, detailPath(viaProposal) + '/lesson/venue', 'PUT', 'Salvar dados do encontro');
  await page.getByRole('button', { name: 'Atualizar aula', exact: true }).click();
  await expect(page.getByText('Sala de teste, endereço sintético.', { exact: true })).toBeVisible();
  await completeLesson(viaProposal, viaProposal.booking.endsAt);
  checks.push('proposal_hold_payment_private_location_attendance_summary_and_acceptance');

  step = 'Cancelar uma aula comprada por oferta dentro do prazo de estorno integral';
  await openOfferCheckout(page);
  await chooseSlot(page, secondDate);
  const earlyCancellation = await pay(page, await createOrder(page));
  await page.getByRole('button', { name: 'Cancelar pedido de serviço', exact: true }).click();
  await expect(page.getByText(/registra reembolso integral dos valores congelados/u)).toBeVisible();
  const refund = await action(page, detailPath(earlyCancellation) + '/cancel', 'POST', 'Confirmar cancelamento do serviço');
  assert.equal(refund.request().postDataJSON().expectedBookingId, earlyCancellation.booking?.id);
  assert.equal(refund.request().postDataJSON().expectedCancellationMode, 'full_refund');
  const refunded = (await refund.json()).order as MarketplaceOrder;
  assert.equal(refunded.status, 'cancelled');
  assert.equal(refunded.paymentStatus, 'refunded');
  await expect(page.getByText('Pedido cancelado e reembolso integral registrado na simulação.', { exact: true })).toBeVisible();
  checks.push('offer_cancellation_binds_booking_and_refunds_before_cutoff');

  step = 'Encaminhar à operação cancelamento fora do prazo de aula comprada por proposta';
  await openProposalCheckout('Aula presencial para praticar a oratória');
  await chooseSlot(page, secondDate);
  const lateCancellation = await pay(page, await createOrder(page));
  assert.ok(lateCancellation.booking);
  offsetMs = Date.parse(lateCancellation.booking.startsAt) - Date.now() - 23 * 60 * 60_000;
  await page.reload();
  await page.getByRole('button', { name: 'Solicitar cancelamento do serviço', exact: true }).click();
  await expect(page.getByText(/O prazo de estorno integral terminou/u)).toBeVisible();
  const referral = await action(page, detailPath(lateCancellation) + '/cancel', 'POST', 'Enviar solicitação de cancelamento');
  assert.equal(referral.request().postDataJSON().expectedBookingId, lateCancellation.booking.id);
  assert.equal(referral.request().postDataJSON().expectedCancellationMode, 'operational');
  const referred = (await referral.json()).order as MarketplaceOrder;
  assert.equal(referred.cancellationPending, true);
  assert.equal(referred.paymentStatus, 'approved');
  await home.goto('http://' + backoffice + ':' + port + '/backoffice/marketplace/orders/' + referred.id);
  await expect(home.getByText(/Ocorrência da aula.*Cancelamento solicitado fora do prazo de estorno integral/u)).toBeVisible();
  offsetMs = 0;
  checks.push('proposal_cancellation_after_cutoff_opens_operation_without_refund');

  step = 'Relato de ausência e contestação';
  await openOfferCheckout(page);
  await chooseSlot(page, firstDate);
  const disputed = await pay(page, await createOrder(page));
  assert.ok(disputed.booking);
  advanceAfter(disputed.booking.endsAt);
  await page.reload();
  const reported = await recordAttendance(page, disputed, 'A outra parte faltou');
  assert.equal(reported.operationalCase?.reason, 'absence_reported');
  await openMentorLesson(disputed);
  const contested = await recordAttendance(mentorPage, disputed, 'A aula aconteceu');
  assert.equal(contested.operationalCase?.reason, 'attendance_disputed');
  await home.goto('http://' + backoffice + ':' + port + '/backoffice/marketplace/orders/' + disputed.id);
  await expect(home.getByText(/Ocorrência da aula.*Presença contestada/u)).toBeVisible();
  await expect(home.getByRole('heading', { name: 'Aula particular', exact: true })).toHaveCount(0);
  await expect(home.getByRole('link', { name: 'Abrir link privado do encontro', exact: true })).toHaveCount(0);
  assert.equal((await call(customer, detailPath(disputed))).json().order.paymentStatus, 'approved');
  await expect(mentorPage.getByRole('button', { name: 'Entregar resumo', exact: true })).toHaveCount(0);
  checks.push('disputed_attendance_opens_operation_without_disclosing_private_lesson');

  step = 'Verificar largura em tela estreita';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByText('Ocorrência encaminhada à operação.', { exact: true })).toBeVisible();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert.deepEqual(pageErrors, []);
  checks.push('mobile_detail_has_no_horizontal_overflow_or_page_errors');
  await mkdir(resolve('.data'), { recursive: true });
  await page.screenshot({ path: resolve('.data/av12-private-lesson-mobile.png'), fullPage: true });
  await writeFile(artifact, JSON.stringify({
    ok: true, phase: 'AV12', recordedAt: new Date().toISOString(), syntheticOnly: true,
    head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    checkoutFixture: false, pageErrors, checks,
  }, null, 2));
  process.stdout.write('AV12 Chromium: ' + checks.length + ' critérios de agenda e aula particular passaram.\n');
} catch (error) {
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(artifact, JSON.stringify({
    ok: false, phase: 'AV12', step, syntheticOnly: true, pageErrors, checkoutFixture: false,
    error: redact(error instanceof Error ? error.stack ?? error.message : String(error)),
  }, null, 2));
  process.stderr.write('AV12 Chromium falhou em ' + step + '. Consulte o artefato local.\n');
  process.exitCode = 1;
} finally {
  await browser?.close();
  await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
}
