import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { chromium, expect, type Browser, type Locator, type Page } from '@playwright/test';
import type { HTTPMethods } from 'fastify';
import { newHumanReviewDraft, type HumanReviewView } from '../server/marketplace-human-review-contract.js';
import type { MarketplaceMentorFinancePage } from '../server/marketplace-finance-contract.js';
import type { MarketplaceOrder } from '../server/marketplace-order-contract.js';
import { startMarketplacePayoutWorker } from '../server/marketplace-payout-worker.js';
import type { MarketplaceServiceCaseDetail, MarketplaceServiceCasesPage } from '../server/marketplace-service-case-contract.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import type { JourneyActor } from '../tests/client-journey-fixture.js';
import { createMarketplaceOrderFixture, orders } from '../tests/marketplace-order-fixture.js';
import { allServices } from '../tests/mentor-offer-fixture.js';

const port = 3034;
const day = 24 * 60 * 60 * 1000;
const artifact = resolve('.data/av15-marketplace-finance-results.json');
const operatorQueue = '/backoffice/marketplace/cases';
const financeApi = '/api/marketplace/me/finance';
const originalPort = process.env.APP_PUBLIC_PORT;
const checks: string[] = [];
const errors: string[] = [];
let fixture: Awaited<ReturnType<typeof createMarketplaceOrderFixture>> | undefined;
let browser: Browser | undefined;
let stopPayouts: (() => Promise<void>) | undefined;
let now: number | undefined;
let step = 'Preparar fixtures AV15';

const scrub = (value: string) => value.replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
const origin = (user: JourneyActor) => `http://${user.host}:${port}`;
const casePanel = (page: Page) => page.getByRole('region', { name: 'Atendimento do pedido' });
const orderPath = (order: MarketplaceOrder) => `${orders}/${order.id}`;
const startsInDays = (days: number) => {
  const value = new Date(Date.now() + days * day);
  value.setUTCHours(10, 0, 0, 0);
  return value.toISOString();
};

async function submit(page: Page, path: string, trigger: Locator, expected?: number) {
  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === path && res.request().method() === 'POST'),
    trigger.click(),
  ]);
  if (expected !== undefined) assert.equal(response.status(), expected, scrub(await response.text()));
  else assert.ok(response.ok(), scrub(await response.text()));
  return response;
}

async function switchCaseTab(page: Page, hidden: boolean) {
  // Client, mentor and operator use separate browser contexts. Headless Chromium may keep all of them visible.
  await page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

try {
  process.env.APP_PUBLIC_PORT = String(port);
  const f = await createMarketplaceOrderFixture({
    services: allServices, requirePrivateLessonBooking: true, requireDevelopmentMentoringBooking: true,
  }, { offsetMs: databaseNow => now === undefined ? 0 : now - databaseNow.getTime() });
  fixture = f;
  const { customer, mentor, operator, stranger } = await f.setup();
  async function call(actor: JourneyActor, path: string, method: HTTPMethods = 'GET', payload?: object) {
    const response = await f.call(actor, path, method, payload);
    assert.ok(response.statusCode < 400, method + ' ' + path + ' ' + scrub(response.body));
    return response;
  }
  async function pay(order: MarketplaceOrder) {
    const result = (await call(customer, orderPath(order) + '/simulate-payment', 'POST', { eventId: randomUUID() }))
      .json<{ order: MarketplaceOrder }>().order;
    assert.equal(result.paymentStatus, 'approved');
    return result;
  }
  const reviewOffer = await f.offer(mentor, 'human_review');
  const reviewOrder = await pay((await f.create(customer, { kind: 'offer', offerId: reviewOffer.id, offerVersion: 1 })).order);
  const reviewPath = orderPath(reviewOrder) + '/human-review';
  const recording = await f.recording(customer);
  const grantPath = orderPath(reviewOrder) + '/materials';
  const grantInput = { expectedMaterialsRevision: 0, resource: { kind: 'recording', recordingId: recording.id } };
  const grantPreview = (await call(customer, grantPath + '/preview', 'POST', grantInput)).json();
  const grant = (await call(customer, grantPath + '/grants', 'POST', {
    ...grantInput, previewFingerprint: grantPreview.previewFingerprint, noticeVersion: grantPreview.noticeVersion,
    consentConfirmed: true, clientKey: randomUUID(),
  })).json().materials.grants[0];
  const started = (await call(mentor, reviewPath + '/start', 'POST', {
    grantId: grant.id, expectedRevision: 0, clientKey: randomUUID(),
  })).json<{ review: HumanReviewView }>().review;
  assert.ok(started.context);
  const draft = newHumanReviewDraft(started.context);
  draft.summary = 'Devolutiva sintética usada para conferir o repasse.';
  draft.practicePlan = ['Repetir a introdução com uma pausa.'];
  for (const item of draft.observations) {
    item.level = started.context.criteria.find(criterion => criterion.id === item.criterionId)?.observable ? 3 : null;
    item.rationale = 'Evidência sintética do critério.';
    item.recommendation = 'Praticar a primeira frase.';
  }
  const saved = (await call(mentor, reviewPath + '/draft', 'PUT', {
    expectedRevision: started.revision, clientKey: randomUUID(), document: draft,
  })).json<{ review: HumanReviewView }>().review;
  const delivered = (await call(mentor, reviewPath + '/submit', 'POST', {
    expectedRevision: saved.revision, clientKey: randomUUID(),
  })).json<{ review: HumanReviewView }>().review;
  await call(customer, reviewPath + '/accept', 'POST', {
    expectedRevision: delivered.revision, clientKey: randomUUID(),
  });

  const finance = async () => (await call(mentor, financeApi)).json<MarketplaceMentorFinancePage>();
  await f.app.listen({ host: '127.0.0.1', port });
  const activeBrowser = await chromium.launch({ channel: 'chromium', headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
  browser = activeBrowser;
  async function session(actor: JourneyActor, width = 1280) {
    const context = await activeBrowser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    const separator = actor.cookie.indexOf('=');
    assert.ok(separator > 0);
    await context.addCookies([{ url: origin(actor), name: actor.cookie.slice(0, separator),
      value: actor.cookie.slice(separator + 1).split(';')[0], httpOnly: true, sameSite: 'Lax' }]);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', error => errors.push(scrub(error.message)));
    return page;
  }
  const client = await session(customer, 360);
  const adviser = await session(mentor);
  const office = await session(operator);
  const path = orderPath(reviewOrder) + '/cases';
  const customerReview = origin(customer) + '/app/services/' + reviewOrder.id;
  const mentorReview = origin(mentor) + '/mentor/services/' + reviewOrder.id;

  step = 'Retomar um repasse após o ciclo de falhas e liquidar a avaliação aceita';
  const failure = await f.db.query(`UPDATE marketplace_payout_jobs
    SET state='failed',attempts=4,available_at=clock_timestamp(),failed_at=clock_timestamp()
    WHERE order_id=$1 AND state='queued'`, [reviewOrder.id]);
  assert.equal(failure.rowCount, 1);
  assert.equal((await finance()).totals.failedPayoutCents, 9000);
  assert.equal((await f.call(customer, financeApi)).statusCode, 403);
  await office.bringToFront();
  await office.goto(origin(operator) + '/backoffice/marketplace/payouts');
  await expect(office.getByRole('heading', { name: 'Repasses com falha', exact: true })).toBeVisible();
  const retry = '/api/backoffice/marketplace/payouts/' + reviewOrder.id + '/retry';
  const requeued = await submit(office, retry, office.getByRole('button', { name: 'Reenfileirar repasse', exact: true }));
  assert.equal((await requeued.json()).generation, 2);
  await expect(office.getByText('Repasse simulado reenfileirado.', { exact: true })).toBeVisible();
  stopPayouts = startMarketplacePayoutWorker(f.db, { clock: f.app.marketplaceCalendarClock });
  await expect.poll(async () => (await finance()).totals.settledPayoutCents, { timeout: 15_000 }).toBe(9000);
  await stopPayouts();
  stopPayouts = undefined;
  checks.push('operator_recovers_failed_job_and_acceptance_authorizes_single_payout');

  step = 'Abrir caso pelo pedido em tela estreita';
  await client.bringToFront();
  await client.goto(customerReview + '#service-cases');
  await expect(casePanel(client)).toBeFocused();
  await casePanel(client).getByRole('button', { name: 'Relatar um problema no serviço', exact: true }).click();
  await casePanel(client).getByLabel('Motivo do caso', { exact: true }).selectOption('quality_disputed');
  const privateReport = 'Relato privado sintético sobre o escopo entregue.';
  await casePanel(client).getByLabel('O que aconteceu', { exact: true }).fill(privateReport);
  const opened = await submit(client, path, casePanel(client).getByRole('button', { name: 'Enviar caso à operação', exact: true }));
  const id = (await opened.json()).case.id as string;
  await expect(casePanel(client).getByText(privateReport, { exact: true })).toBeVisible();
  await expect.poll(() => client.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  assert.equal((await f.call(stranger, path + '/' + id)).statusCode, 404);
  checks.push('owned_service_case_mobile_open_and_account_isolation');

  step = 'Reter o relato da contraparte e preservar o rascunho do operador em conflito';
  const officeApi = `/api${operatorQueue}/${id}`;
  await office.bringToFront();
  await office.goto(origin(operator) + operatorQueue);
  await office.getByRole('link', { name: 'Abrir caso', exact: true }).click();
  await expect(office.getByText(privateReport, { exact: true })).toBeVisible();
  await office.getByLabel('Decisão do caso', { exact: true }).selectOption('refund');
  await office.getByLabel('Tipo de estorno', { exact: true }).selectOption('partial');
  await office.getByLabel('Valor do estorno em reais', { exact: true }).fill('33,33');
  const reason = 'Ajuste proporcional pela divergência de escopo apresentada no caso.';
  await office.getByLabel('Fundamente a decisão', { exact: true }).fill(reason);
  await switchCaseTab(office, true);
  await expect(office.getByText(privateReport, { exact: true })).toHaveCount(0);
  await adviser.bringToFront();
  await adviser.goto(mentorReview);
  await casePanel(adviser).getByRole('button', { name: 'Consultar caso', exact: true }).click();
  await expect(casePanel(adviser).getByText(privateReport, { exact: true })).toHaveCount(0);
  const privateResponse = 'Resposta sintética do mentor com o contexto do pedido.';
  const responseInput = casePanel(adviser).getByLabel('Sua resposta', { exact: true });
  const responseButton = casePanel(adviser).getByRole('button', { name: 'Registrar resposta no caso', exact: true });
  const responsePath = path + '/' + id + '/responses';
  let firstAttempt: unknown;
  await adviser.route(`**${responsePath}`, async route => {
    firstAttempt = route.request().postDataJSON();
    const committed = await route.fetch();
    assert.ok(committed.ok(), scrub(await committed.text()));
    await route.abort('failed');
  }, { times: 1 });
  await responseInput.fill(privateResponse);
  await responseButton.click();
  await expect(casePanel(adviser).getByRole('alert')).toContainText('Verifique sua conexão');
  await switchCaseTab(adviser, true);
  await switchCaseTab(adviser, false);
  await expect(casePanel(adviser).getByRole('list', { name: 'Histórico do caso' })
    .getByText(privateResponse, { exact: true })).toBeVisible();
  await expect(responseInput).toHaveValue(privateResponse);
  const answered = await submit(adviser, responsePath, responseButton);
  assert.deepEqual(answered.request().postDataJSON(), firstAttempt);
  const answer = await answered.json() as MarketplaceServiceCaseDetail & { replay: boolean };
  assert.equal(answer.replay, true);
  assert.equal(answer.narratives.filter(item => item.kind === 'response' && item.text === privateResponse).length, 1);
  const answeredRevision = answer.case.revision;
  checks.push('participant_replays_committed_response_after_connection_loss_and_tab_return');
  await office.bringToFront();
  await switchCaseTab(office, false);
  await expect(office.getByText(privateResponse, { exact: true })).toBeVisible();
  await expect(office.getByLabel('Fundamente a decisão', { exact: true })).toHaveValue(reason);
  const laterResponse = 'Informação complementar sintética após o retorno da aba.';
  await call(mentor, path + '/' + id + '/responses', 'POST', {
    expectedRevision: answeredRevision, clientKey: randomUUID(), narrative: laterResponse,
  });
  const decisionButton = office.getByRole('button', { name: 'Registrar decisão do caso', exact: true });
  await submit(office, officeApi + '/decision', decisionButton, 409);
  await expect(office.getByLabel('Fundamente a decisão', { exact: true })).toHaveValue(reason);
  await office.getByRole('button', { name: 'Atualizar sem perder a decisão', exact: true }).click();
  await expect(office.getByText(laterResponse, { exact: true })).toBeVisible();
  await expect(office.getByLabel('Valor do estorno em reais', { exact: true })).toHaveValue('33,33');
  checks.push('case_response_is_scoped_and_operator_refresh_preserves_draft');

  step = 'Estornar parcialmente após repasse e mostrar os lançamentos reconciliados';
  await submit(office, officeApi + '/decision', decisionButton);
  await expect(office.getByText('Decisão registrada.', { exact: true })).toBeVisible();
  await client.bringToFront();
  await client.goto(customerReview);
  await expect(client.getByText('Parcialmente reembolsado na simulação', { exact: true })).toBeVisible();
  await adviser.bringToFront();
  await adviser.goto(origin(mentor) + '/mentor/finance');
  await expect(adviser.getByRole('heading', { name: 'Extrato simulado', exact: true })).toBeVisible();
  await expect(adviser.getByRole('heading', { name: 'Estorno parcial', exact: true })).toBeVisible();
  await expect(adviser.getByRole('heading', { name: 'Compensação após repasse', exact: true })).toBeVisible();
  const entries = (await finance()).entries;
  assert.ok(entries.some(item => item.orderId === reviewOrder.id && item.kind === 'partial_refund'
    && item.grossDeltaCents === -3333 && item.commissionDeltaCents === -333 && item.mentorDeltaCents === -3000));
  assert.ok(entries.some(item => item.orderId === reviewOrder.id && item.kind === 'payout_compensation' && item.payoutDeltaCents === -3000));
  checks.push('partial_refund_and_post_payout_compensation_reconcile');

  step = 'Levar o encaminhamento de aula e programa para a fila de operação';
  await call(mentor, '/api/marketplace/me/calendar', 'PUT', {
    expectedRevision: 0, timeZone: 'UTC', exceptions: [], minNoticeMinutes: 0, bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
    weekly: Array.from({ length: 7 }, (_, index) => ({ weekday: index + 1, startMinute: 480, endMinute: 1080 })),
  });
  const lessonOffer = await f.offer(mentor, 'private_lesson');
  const lesson = await pay((await f.create(customer, { kind: 'offer', offerId: lessonOffer.id, offerVersion: 1 }, startsInDays(3))).order);
  const selected = await f.selection(customer, mentor, 'development_mentoring');
  const program = await pay((await f.create(customer, selected.source, startsInDays(5))).order);
  assert.ok(lesson.booking);
  assert.ok(program.booking);
  now = Date.parse(lesson.booking.endsAt) + 1;
  const lessonPath = orderPath(lesson) + '/lesson';
  const lessonView = (await call(mentor, lessonPath)).json();
  await call(mentor, lessonPath + '/attendance', 'POST', {
    expectedRevision: lessonView.revision, expectedBookingId: lesson.booking.id, claim: 'other_absent', clientKey: randomUUID(),
  });
  const lessonCases = (await call(customer, orderPath(lesson) + '/cases')).json<MarketplaceServiceCasesPage>();
  assert.equal(lessonCases.cases[0].reason, 'absence_reported');
  now = Date.parse(program.booking.startsAt) - 60_000;
  const programView = (await call(customer, orderPath(program))).json<{ order: MarketplaceOrder }>().order;
  await call(customer, orderPath(program) + '/cancel', 'POST', {
    expectedRevision: programView.revision, expectedBookingId: program.booking.id,
    expectedCancellationMode: 'operational', clientKey: randomUUID(),
  });
  const programCases = (await call(customer, orderPath(program) + '/cases')).json<MarketplaceServiceCasesPage>();
  assert.equal(programCases.cases[0].reason, 'cancellation_requested');
  await office.bringToFront();
  await office.goto(origin(operator) + operatorQueue);
  await expect(office.getByRole('heading', { name: 'Ausência informada', exact: true })).toBeVisible();
  await expect(office.getByRole('heading', { name: 'Solicitação de cancelamento', exact: true })).toBeVisible();
  assert.ok((await finance()).totals.retainedPayoutCents >= 18000);
  checks.push('lesson_absence_and_program_cancellation_open_cases_and_hold_payout');

  step = 'Concluir pelo comprovante após expurgo, com revalidação ao voltar à aba';
  const programCaseId = programCases.cases[0].id;
  await office.goto(origin(operator) + operatorQueue + '/' + programCaseId);
  await expect(office.getByLabel('Fundamente a decisão', { exact: true })).toBeVisible();
  await office.getByLabel('Fundamente a decisão', { exact: true }).fill('Rascunho operacional sintético antes da retenção.');
  await switchCaseTab(office, true);
  await adviser.bringToFront();
  const scope = { orgId: customer.orgId, userId: customer.userId };
  const selection = await privacyPlan(f.db, f.storage, scope);
  await applyPrivacy(f.db, f.storage, scope, selection.fingerprint);
  await office.bringToFront();
  await switchCaseTab(office, false);
  await expect(office.getByText(/O contexto do atendimento foi retirado pela retenção/)).toBeVisible();
  await expect(office.getByLabel('Fundamente a decisão', { exact: true })).toHaveCount(0);
  await office.getByLabel('Decisão do caso', { exact: true }).selectOption('refund');
  const preserved = await submit(office, '/api' + operatorQueue + '/' + programCaseId + '/decision',
    office.getByRole('button', { name: 'Registrar decisão do caso', exact: true }));
  const transmitted = preserved.request().postDataJSON();
  assert.equal(transmitted.reasonCode, 'retained_receipt');
  assert.equal(Object.hasOwn(transmitted, 'reason'), false);
  await expect(office.getByText(/Fundamento registrado · Comprovante financeiro preservado/)).toBeVisible();
  checks.push('privacy_removes_stale_context_and_preserves_structured_financial_decision');

  assert.deepEqual(errors, []);
  await mkdir(dirname(artifact), { recursive: true });
  await writeFile(artifact, JSON.stringify({
    phase: 'AV15', head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    syntheticOnly: true, checks, pageErrors: errors, ok: true,
  }, null, 2));
  process.stdout.write(`AV15 Chromium: ${checks.length} critérios de casos e financeiro passaram.\n`);
} catch (error) {
  process.stderr.write(step + ' · ' + scrub(error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
} finally {
  await browser?.close();
  await stopPayouts?.();
  await fixture?.close();
  if (originalPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = originalPort;
}
