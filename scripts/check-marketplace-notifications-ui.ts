import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, expect, type Browser, type Locator, type Page } from '@playwright/test';
import type { HTTPMethods } from 'fastify';
import type { CheckoutPreview, CheckoutSource, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { OfferPreview, OwnOffer } from '../server/mentor-offers.js';
import type { MentorProfileView } from '../server/mentor-profiles.js';
import { completeOffer, offerProfessional } from '../tests/mentor-offer-fixture.js';
import { createPasswordFixture, passwordHeaders, testPassword, type PasswordUser } from '../tests/password-identity-fixture.js';

const port = 3033;
const host = 'av03-matraca.localhost';
const base = 'http://' + host + ':' + port;
const ordersApi = '/api/marketplace/me/orders';
const inboxApi = '/api/marketplace/me/notifications';
const artifact = resolve('.data/av14-marketplace-notifications-results.json');
const previousPort = process.env.APP_PUBLIC_PORT;
const day = 24 * 60 * 60 * 1000;
const checks: string[] = [];
const pageErrors: string[] = [];
const scrub = (value: string) => value.replaceAll(testPassword, '[REDACTED]').replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
const paymentNotice = 'Pagamento simulado confirmado';
const lessonReminder = 'Sua aula particular se aproxima';
const lessonTitle = 'Aula confirmada para praticar a abertura';
const pendingTitle = 'Aula pendente para treinar perguntas';
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined;
let browser: Browser | undefined;
let offsetMs = 0;
let step = 'Preparar contas e serviços sintéticos';

const nav = (page: Page, side: 'client' | 'mentor' = 'client') => page.getByRole('navigation', {
  name: side === 'client' ? 'Navegação do seu espaço' : 'Navegação do mentor',
});
const inbox = (page: Page) => page.getByRole('region', { name: 'Caixa de notificações' });
const preference = (page: Page) => page.getByRole('checkbox', { name: 'Lembretes opcionais', exact: true });
const notice = (page: Page, title: string) => inbox(page).getByRole('listitem').filter({
  has: page.getByRole('heading', { name: title, exact: true }),
});

async function mutate(page: Page, method: HTTPMethods, pathname: string | ((value: string) => boolean), control: Locator) {
  const [response] = await Promise.all([
    page.waitForResponse(response => {
      const path = new URL(response.url()).pathname;
      return response.request().method() === method && (typeof pathname === 'string' ? path === pathname : pathname(path));
    }),
    control.click(),
  ]);
  if (!response.ok()) assert.equal(response.status(), 200, method + ' ' + new URL(response.url()).pathname + ' ' + scrub(await response.text()));
  return response;
}

async function assertNarrowLayout(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const root = document.documentElement;
    return root.scrollWidth - root.clientWidth;
  })).toBe(0);
}

try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({ host, marketplaceClockFixture: { offsetMs: () => offsetMs } });
  const { app, db, org } = fixture;
  const broker = await fixture.tenant('backoffice', 'av03-backoffice.localhost');
  const customer = await fixture.seedUser({ password: testPassword, roles: ['student', 'mentor'] });
  const mentor = await fixture.seedUser({ password: testPassword, roles: ['mentor'] });
  const operator = await fixture.seedUser({ org: broker, roles: ['operator'] });
  const sessions = new Map<string, string>();
  for (const user of [customer, mentor, operator]) sessions.set(user.userId, await fixture.seedSession(user));

  async function call(user: PasswordUser, path: string, method: HTTPMethods, payload: object, status = 200) {
    const response = await app.inject({ method, url: path, headers: passwordHeaders(user, sessions.get(user.userId)), payload });
    if (response.statusCode !== status) assert.equal(response.statusCode, status, method + ' ' + path + ' ' + scrub(response.body));
    return response;
  }

  await db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2),($1,$3)', [org.orgId, customer.userId, mentor.userId]);
  const profilePath = '/api/marketplace/me/mentor-profile';
  const saved = (await call(mentor, profilePath, 'PUT', {
    expectedRevision: 0, draft: offerProfessional, avatarAssetId: null, proofAssetIds: [],
  })).json<MentorProfileView>();
  const submitted = (await call(mentor, profilePath + '/submit', 'POST', {
    expectedRevision: saved.profile.revision, expectedApplicationRevision: saved.application.revision,
  })).json<MentorProfileView>();
  await call(operator, '/api/backoffice/marketplace/mentor-profiles/' + mentor.userId + '/decisions', 'POST', {
    action: 'approve', reason: 'Aprovação sintética para o roteiro de notificações.',
    expectedRevision: submitted.profile.revision, expectedApplicationRevision: submitted.application.revision,
  });
  await call(mentor, '/api/marketplace/me/calendar', 'PUT', {
    expectedRevision: 0, timeZone: 'UTC', exceptions: [], minNoticeMinutes: 0,
    bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
    weekly: Array.from({ length: 7 }, (_, index) => ({ weekday: index + 1, startMinute: 540, endMinute: 900 })),
  });

  async function place(title: string, days: number) {
    const { offer } = (await call(mentor, '/api/marketplace/me/offers', 'POST', {
      clientKey: randomUUID(), draft: { ...completeOffer('private_lesson'), title },
    }, 201)).json<{ offer: OwnOffer }>();
    const offerPath = '/api/marketplace/me/offers/' + offer.id;
    const headers = passwordHeaders(mentor, sessions.get(mentor.userId));
    const response = await app.inject({ method: 'GET', url: offerPath + '/preview', headers });
    assert.equal(response.statusCode, 200, 'Prévia sintética da oferta');
    const preview = response.json<OfferPreview>();
    await call(mentor, offerPath + '/publish', 'POST', { expectedRevision: offer.revision, policyVersion: preview.policyVersion });
    const source: CheckoutSource = { kind: 'offer', offerId: offer.id, offerVersion: 1 };
    const start = new Date(Date.now() + days * day);
    start.setUTCHours(10, 0, 0, 0);
    const startsAt = start.toISOString();
    const { previewFingerprint } = (await call(customer, ordersApi + '/preview', 'POST', {
      source, startsAt,
    })).json<CheckoutPreview>();
    return (await call(customer, ordersApi, 'POST', {
      source, startsAt, previewFingerprint, clientKey: randomUUID(), termsConfirmed: true,
    }, 201)).json<{ order: MarketplaceOrder }>().order;
  }

  const placed = await place(lessonTitle, 4);
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({
    channel: 'chromium', headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'],
  });
  async function signIn(user: PasswordUser, target: string) {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.on('pageerror', error => pageErrors.push(scrub(error.message)));
    page.setDefaultTimeout(15000);
    await page.goto(base + '/login');
    await page.getByLabel('Seu e-mail', { exact: true }).fill(user.email);
    await page.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await mutate(page, 'POST', '/api/auth/login', page.getByRole('button', { name: 'Entrar', exact: true }));
    await expect(page).toHaveURL(base + target);
    return page;
  }

  step = 'Hoje oferece o pedido pendente e reflete a reserva confirmada';
  const learner = await signIn(customer, '/app/today');
  const adviser = await signIn(mentor, '/mentor');
  const lessonTarget = '/app/services/' + placed.id;
  const todayAction = learner.getByRole('link', { name: 'Acompanhar pedido', exact: true });
  await expect(learner.getByText(/Confirmar pagamento simulado/u)).toBeVisible();
  await expect(todayAction).toHaveAttribute('href', lessonTarget);
  await todayAction.click();
  await expect(learner).toHaveURL(base + lessonTarget);
  const settled = await mutate(learner, 'POST', '/api/marketplace/orders/' + placed.id + '/simulate-payment',
    learner.getByRole('button', { name: 'Simular pagamento', exact: true }));
  const { order: paid } = await settled.json() as { order: MarketplaceOrder };
  assert.equal(paid.booking?.status, 'confirmed');
  await nav(learner).getByRole('link', { name: 'Hoje', exact: true }).click();
  await expect(learner.getByText(/Consultar o horário e o acesso ao encontro/u)).toBeVisible();
  await expect(todayAction).toHaveAttribute('href', lessonTarget);

  const pending = await place(pendingTitle, 5);
  await learner.reload();
  await expect(learner.getByText(/Confirmar pagamento simulado/u)).toBeVisible();
  await expect(todayAction).toHaveAttribute('href', '/app/services/' + pending.id);
  checks.push('today_links_to_correct_pending_and_confirmed_order');

  step = 'Atendimentos reage aos filtros sem deslocar o foco';
  await nav(adviser, 'mentor').getByRole('link', { name: 'Atendimentos', exact: true }).click();
  const confirmedLink = adviser.getByRole('link', { name: lessonTitle, exact: true });
  const pendingLink = adviser.getByRole('link', { name: pendingTitle, exact: true });
  await expect(confirmedLink).toHaveAttribute('href', '/mentor/services/' + placed.id);
  await expect(pendingLink).toHaveAttribute('href', '/mentor/services/' + pending.id);
  const filterBar = adviser.getByRole('group', { name: 'Filtros de pedidos' });
  const focus = filterBar.getByRole('combobox', { name: 'Próxima ação', exact: true });
  const deadline = filterBar.getByRole('combobox', { name: 'Prazo', exact: true });
  await focus.focus();
  await focus.selectOption('action');
  await expect(confirmedLink).toBeVisible();
  await expect(pendingLink).toHaveCount(0);
  await expect(focus).toBeFocused();
  await focus.selectOption('waiting');
  await expect(pendingLink).toBeVisible();
  await expect(confirmedLink).toHaveCount(0);
  await expect(focus).toBeFocused();
  await deadline.focus();
  await deadline.selectOption('overdue');
  await expect(adviser.getByText('Nenhum pedido de serviço nesta página.', { exact: true })).toBeVisible();
  await expect(deadline).toBeFocused();
  await deadline.selectOption('all');
  await expect(pendingLink).toBeVisible();
  await focus.selectOption('all');
  await expect(confirmedLink).toBeVisible();
  await expect(pendingLink).toBeVisible();
  checks.push('mentor_order_actions_and_deadline_filters_keep_focus_and_clear');

  step = 'Notificar cliente e mentor e abrir o pedido exato em cada área';
  await nav(learner).getByRole('link', { name: 'Notificações', exact: true }).click();
  await nav(adviser, 'mentor').getByRole('link', { name: 'Notificações', exact: true }).click();
  const learnerNotice = notice(learner, paymentNotice);
  const mentorNotice = notice(adviser, paymentNotice);
  await expect(learnerNotice).toHaveCount(1);
  await expect(mentorNotice).toHaveCount(1);
  for (const { page, side, item, target } of [
    { page: learner, side: 'client', item: learnerNotice, target: lessonTarget },
    { page: adviser, side: 'mentor', item: mentorNotice, target: '/mentor/services/' + placed.id },
  ] as const) {
    const link = item.getByRole('link', { name: 'Abrir pedido', exact: true });
    await expect(link).toHaveAttribute('href', target);
    await link.click();
    await expect(page).toHaveURL(base + target);
    await expect(page.getByRole('heading', { name: 'Pedido de serviço', exact: true })).toBeVisible();
    await nav(page, side).getByRole('link', { name: 'Notificações', exact: true }).click();
  }
  checks.push('payment_notifies_both_participants_with_role_correct_order_links');

  step = 'A leitura persiste e o mesmo comando pode ser repetido';
  await expect(inbox(learner)).toContainText('1 notificação não lida.');
  const marked = await mutate(learner, 'POST', path => path.startsWith(inboxApi + '/') && path.endsWith('/read'),
    learnerNotice.getByRole('button', { name: 'Marcar como lida', exact: true }));
  const readReceipt = await marked.json() as { readAt: string };
  assert.ok(readReceipt.readAt && Number.isFinite(Date.parse(readReceipt.readAt)));
  await expect(inbox(learner)).toContainText('0 notificações não lidas.');
  const replay = await learner.request.post(marked.url(), { headers: { origin: base, 'x-matraca-request': '1' } });
  assert.equal(replay.status(), 200, 'Reenvio da leitura pela mesma sessão');
  assert.deepEqual(await replay.json(), readReceipt);
  await learner.reload();
  await expect(learnerNotice).toContainText('Lida');
  await expect(learnerNotice.getByRole('button', { name: 'Marcar como lida', exact: true })).toHaveCount(0);
  await expect(inbox(adviser)).toContainText('1 notificação não lida.');
  checks.push('notification_read_is_persistent_idempotent_and_recipient_scoped');

  step = 'Silenciar lembretes na conta dupla e confirmar persistência entre os perfis';
  offsetMs = Date.parse(paid.booking!.startsAt) - day / 2 - Date.now();
  await learner.getByRole('button', { name: 'Atualizar notificações', exact: true }).click();
  await expect(notice(learner, lessonReminder)).toHaveCount(1);
  await expect(preference(learner)).toBeChecked();
  const savedPreference = await mutate(learner, 'PUT', inboxApi + '/preferences', preference(learner));
  assert.deepEqual(await savedPreference.json(), { optionalReminders: false });
  await expect(learner.getByText('Preferência salva.', { exact: true })).toBeVisible();
  await expect(notice(learner, lessonReminder)).toHaveCount(0);
  await expect(learnerNotice).toHaveCount(1);
  await learner.reload();
  await expect(preference(learner)).not.toBeChecked();
  await expect(learnerNotice).toContainText('Lida');
  await nav(learner).getByRole('link', { name: 'Área de mentor', exact: true }).click();
  await nav(learner, 'mentor').getByRole('link', { name: 'Notificações', exact: true }).click();
  await expect(learner).toHaveURL(base + '/mentor/notifications');
  await expect(preference(learner)).not.toBeChecked();
  await expect(inbox(learner)).toContainText('Nenhuma notificação nesta página.');
  await learner.reload();
  await expect(preference(learner)).not.toBeChecked();
  const enabledFromMentor = await mutate(learner, 'PUT', inboxApi + '/preferences', preference(learner));
  assert.deepEqual(await enabledFromMentor.json(), { optionalReminders: true });
  await learner.reload();
  await expect(preference(learner)).toBeChecked();
  const disabledFromMentor = await mutate(learner, 'PUT', inboxApi + '/preferences', preference(learner));
  assert.deepEqual(await disabledFromMentor.json(), { optionalReminders: false });
  await learner.reload();
  await expect(preference(learner)).not.toBeChecked();
  await expect(preference(adviser)).toBeChecked();
  checks.push('optional_reminder_preference_persists_across_both_roles_without_hiding_payment');

  step = 'Falha transitória do inbox preserva as preferências e permite recuperar em tela estreita';
  await learner.setViewportSize({ width: 360, height: 780 });
  await nav(learner, 'mentor').getByRole('link', { name: 'Área de cliente', exact: true }).click();
  await nav(learner).getByRole('link', { name: 'Notificações', exact: true }).click();
  await expect(learnerNotice).toContainText('Lida');
  const audience = (url: URL) => url.pathname === inboxApi && url.searchParams.get('side') === 'client';
  await learner.route(audience, route => route.fulfill({ status: 503, json: { error: 'Falha temporária sintética.' } }));
  await learner.getByRole('button', { name: 'Atualizar notificações', exact: true }).click();
  const readError = learner.getByRole('alert').filter({ hasText: 'Não foi possível consultar suas notificações.' });
  await expect(readError).toBeVisible();
  await expect(preference(learner)).toBeEnabled();
  await expect(preference(learner)).not.toBeChecked();
  await assertNarrowLayout(learner);
  await learner.unroute(audience);
  await readError.getByRole('button', { name: 'Tentar novamente', exact: true }).click();
  await expect(learnerNotice).toContainText('Lida');
  await expect(notice(learner, lessonReminder)).toHaveCount(0);
  await assertNarrowLayout(learner);
  await nav(learner).getByRole('link', { name: 'Hoje', exact: true }).click();
  await expect(todayAction).toHaveAttribute('href', lessonTarget);
  await assertNarrowLayout(learner);
  await adviser.setViewportSize({ width: 360, height: 780 });
  await nav(adviser, 'mentor').getByRole('link', { name: 'Atendimentos', exact: true }).click();
  await expect(confirmedLink).toBeVisible();
  await expect(filterBar).toBeVisible();
  await focus.focus();
  await focus.selectOption('action');
  await expect(confirmedLink).toBeVisible();
  await expect(pendingLink).toHaveCount(0);
  await expect(focus).toBeFocused();
  await assertNarrowLayout(adviser);
  assert.deepEqual(pageErrors, []);
  checks.push('mobile_inbox_recovers_from_fetch_failure_and_filters_fit_viewport');

  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(artifact, JSON.stringify({
    ok: true, phase: 'AV14', head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    recordedAt: new Date().toISOString(), syntheticOnly: true, checkoutFixture: false, checks, pageErrors,
  }, null, 2));
  process.stdout.write('AV14 Chromium: ' + checks.length + ' critérios de notificações e acompanhamento passaram.\n');
} catch (cause) {
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(artifact, JSON.stringify({
    ok: false, phase: 'AV14', step, syntheticOnly: true, checks, pageErrors,
    error: scrub(cause instanceof Error ? cause.stack ?? cause.message : String(cause)),
  }, null, 2));
  process.stderr.write('AV14 Chromium falhou em ' + step + '. Consulte o artefato local.\n');
  process.exitCode = 1;
} finally {
  await browser?.close();
  await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
}
