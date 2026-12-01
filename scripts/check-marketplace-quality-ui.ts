import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, expect, type Browser, type Locator, type Page } from '@playwright/test';
import type { HTTPMethods } from 'fastify';
import type { MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { MarketplaceReputationModeration } from '../server/marketplace-reputation-contract.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import { deliverAvulsoHumanReview } from '../tests/avulso-service-fixture.js';
import type { JourneyActor } from '../tests/client-journey-fixture.js';
import { createMarketplaceOrderFixture, orders } from '../tests/marketplace-order-fixture.js';

const port = 3035;
const previousPort = process.env.APP_PUBLIC_PORT;
const previousOrigin = process.env.MATRACA_AVULSO_METRIC_ORIGIN;
const checks: string[] = [], errors: string[] = [];
const scrub = (value: string) => value.replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
const host = (actor: JourneyActor) => `http://${actor.host}:${port}`;
let fixture: Awaited<ReturnType<typeof createMarketplaceOrderFixture>> | undefined;
let browser: Browser | undefined;
let step = 'Preparar pedido AV16';

async function command(page: Page, path: string, method: string, trigger: Locator, expected?: number) {
  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === path && res.request().method() === method),
    trigger.click(),
  ]);
  if (expected === undefined) assert.ok(response.ok(), scrub(await response.text()));
  else assert.equal(response.status(), expected, scrub(await response.text()));
  return response;
}

async function changeVisibility(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

try {
  process.env.APP_PUBLIC_PORT = String(port);
  process.env.MATRACA_AVULSO_METRIC_ORIGIN = 'synthetic';
  const f = await createMarketplaceOrderFixture();
  fixture = f;
  const { customer, mentor, operator, stranger } = await f.setup();
  const publicRead = (url: string) => f.app.inject({ url, headers: { host: customer.host } });
  const prepared = await f.goal(customer);
  const offer = await f.offer(mentor);
  const { order } = await f.create(customer, { kind: 'offer', offerId: offer.id, offerVersion: 1 });
  const api = `${orders}/${order.id}`;
  async function call<T>(actor: JourneyActor, path: string, method: HTTPMethods = 'GET', payload?: object) {
    const response = await f.call(actor, path, method, payload);
    assert.ok(response.statusCode < 400, `${method} ${path} ${response.statusCode} · ${scrub(response.body)}`);
    return response.json<T>();
  }
  const approved = await call<{ order: MarketplaceOrder }>(customer, api + '/simulate-payment', 'POST', { eventId: randomUUID() });
  assert.equal(approved.order.paymentStatus, 'approved');
  const { reviewPath } = await deliverAvulsoHumanReview(f, customer, mentor, order.id);
  assert.equal((await f.call(stranger, api + '/reputation')).statusCode, 404);

  await f.app.listen({ host: '127.0.0.1', port });
  const active = await chromium.launch({ channel: 'chromium', headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
  browser = active;
  async function page(actor: JourneyActor, width = 1280, signedIn = true) {
    const context = await active.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    if (signedIn) {
      const [pair] = actor.cookie.split(';'), separator = pair.indexOf('=');
      assert.ok(separator > 0);
      await context.addCookies([{ url: host(actor), name: pair.slice(0, separator), value: pair.slice(separator + 1),
        httpOnly: true, sameSite: 'Lax' }]);
    }
    const current = await context.newPage();
    current.setDefaultTimeout(15_000);
    current.on('pageerror', error => errors.push(scrub(error.message)));
    return current;
  }
  const client = await page(customer, 360), adviser = await page(mentor), office = await page(operator), visitor = await page(customer, 390, false);
  const serviceClient = host(customer) + '/app/services/' + order.id;
  const serviceMentor = host(mentor) + '/mentor/services/' + order.id;
  const profile = host(customer) + '/mentors/' + mentor.userId;
  const reputation = api + '/reputation';
  const panel = (current: Page) => current.getByRole('region', { name: 'Avaliação do atendimento' });
  const publicPanel = () => visitor.getByRole('region', { name: 'Avaliações de clientes' });

  step = 'Aceitar a entrega em tela estreita e ver reputação e prática contextual';
  await client.goto(serviceClient);
  await expect(client.getByRole('button', { name: 'Aceitar avaliação humana', exact: true })).toBeVisible();
  await expect(client.getByRole('button', { name: 'Avaliar atendimento', exact: true })).toHaveCount(0);
  await client.getByRole('button', { name: 'Aceitar avaliação humana', exact: true }).click();
  await command(client, reviewPath + '/accept', 'POST', client.getByRole('button', { name: 'Confirmar aceite da avaliação', exact: true }));
  await expect(client.getByText('DEPOIS DA AVALIAÇÃO HUMANA', { exact: true })).toBeVisible();
  await expect(client.getByRole('link', { name: 'Praticar agora', exact: true })).toHaveAttribute('href', '/app/recordings?goalId=' + prepared.goal.id);
  await expect.poll(() => client.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  checks.push('acceptance_refreshes_rating_and_practice_link_without_navigation');

  step = 'Publicar uma avaliação de compra e a resposta do mentor';
  const comment = 'Os exercícios deixaram clara a próxima etapa da prática.';
  const reply = 'Para a próxima tentativa, mantenha a primeira frase curta.';
  await panel(client).getByRole('button', { name: 'Avaliar atendimento', exact: true }).click();
  await panel(client).getByLabel('Nota do atendimento', { exact: true }).selectOption('5');
  await panel(client).getByLabel('Comentário público (opcional)', { exact: true }).fill(comment);
  await command(client, reputation, 'PUT', panel(client).getByRole('button', { name: 'Publicar avaliação', exact: true }));
  await expect(panel(client).getByText('Avaliação salva.', { exact: true })).toBeVisible();

  await adviser.goto(serviceMentor);
  await panel(adviser).getByRole('button', { name: 'Responder à avaliação', exact: true }).click();
  await panel(adviser).getByLabel('Resposta pública', { exact: true }).fill(reply);
  await command(adviser, reputation + '/reply', 'PUT', panel(adviser).getByRole('button', { name: 'Publicar resposta', exact: true }));
  await visitor.goto(profile);
  await expect(publicPanel().getByText(comment, { exact: true })).toBeVisible();
  await expect(publicPanel().getByText(reply, { exact: true })).toBeVisible();
  await expect(publicPanel().getByText(/5 de 5 em 1 avaliação/)).toBeVisible();
  const visible = await publicRead('/api/marketplace/mentors/' + mentor.userId + '/reputation');
  assert.equal(visible.statusCode, 200);
  const projection = visible.body;
  assert.doesNotMatch(projection, /"orderId"|"clientId"|"userId"/u);
  checks.push('public_profile_lists_verified_review_and_mentor_reply_without_private_identifiers');

  step = 'Denunciar uma resposta e aplicar moderação somente sobre ela';
  await client.reload();
  await panel(client).getByRole('button', { name: 'Denunciar resposta', exact: true }).click();
  await panel(client).getByLabel('Motivo da denúncia', { exact: true }).selectOption('privacy');
  const reportText = 'Demonstração sintética de solicitação de moderação.';
  await panel(client).getByLabel('O que a operação deve verificar?', { exact: true }).fill(reportText);
  await command(client, reputation + '/reports', 'POST', panel(client).getByRole('button', { name: 'Enviar denúncia', exact: true }));
  await visitor.reload();
  await expect(publicPanel().getByText(reply, { exact: true })).toBeVisible();

  await office.goto(host(operator) + '/backoffice/marketplace/reputation');
  await office.getByRole('button', { name: 'Consultar denúncia', exact: true }).click();
  const evidence = office.getByRole('region', { name: 'Detalhes da denúncia' });
  await expect(evidence.getByText(reply, { exact: true })).toBeVisible();
  const reportId = new URL(office.url()).searchParams.get('report');
  assert.ok(reportId);
  const moderation = '/api/backoffice/marketplace/reputation/' + reportId;
  const action = evidence.getByLabel('Decisão', { exact: true });
  const justification = evidence.getByLabel('Justificativa da decisão', { exact: true });
  const decisionButton = evidence.getByRole('button', { name: 'Registrar decisão', exact: true });
  const reason = 'Ocultar a resposta da demonstração após revisão.';
  await action.selectOption('hide');
  await justification.fill(reason);
  const prior = await call<MarketplaceReputationModeration>(operator, moderation);
  await call(operator, moderation + '/decision', 'POST', {
    action: 'hide', expectedRevision: prior.expectedRevision, clientKey: randomUUID(), reason,
  });
  await command(office, moderation + '/decision', 'POST', decisionButton, 409);
  await changeVisibility(office, true);
  await expect(evidence.getByText(reportText, { exact: true })).toHaveCount(0);
  await changeVisibility(office, false);
  await expect(action.locator('option[value="restore"]')).toHaveCount(1);
  await expect(action).toHaveValue('');
  await expect(justification).toHaveValue(reason);
  await expect(decisionButton).toBeDisabled();
  await visitor.reload();
  await expect(publicPanel().getByText(comment, { exact: true })).toBeVisible();
  await expect(publicPanel().getByText(reply, { exact: true })).toHaveCount(0);
  checks.push('report_requires_operator_action_and_hiding_reply_keeps_rating');
  checks.push('stale_moderation_intent_requires_explicit_selection_for_new_revision');

  step = 'Ocultar e restaurar uma oferta sem trocar os termos do pedido';
  const curation = host(operator) + '/backoffice/marketplace/curation?kind=offer&target=' + offer.id;
  const publicOffer = '/api/marketplace/offers/' + offer.id;
  assert.equal((await publicRead(publicOffer)).statusCode, 200);
  await office.goto(curation);
  const curationForm = office.getByLabel('Motivo da decisão', { exact: true });
  await curationForm.selectOption('temporary_review');
  await office.getByRole('button', { name: 'Ocultar publicação', exact: true }).click();
  await expect(office.getByText('Ocultação registrada.', { exact: true })).toBeVisible();
  assert.equal((await publicRead(publicOffer)).statusCode, 404);
  assert.deepEqual((await call<{ order: MarketplaceOrder }>(customer, api)).order.document, approved.order.document);
  await curationForm.selectOption('review_completed');
  await office.getByRole('button', { name: 'Restaurar publicação', exact: true }).click();
  await expect(office.getByText('Restauração registrada.', { exact: true })).toBeVisible();
  assert.equal((await publicRead(publicOffer)).statusCode, 200);
  checks.push('operator_curates_offer_and_preserves_purchased_terms');

  step = 'Separar as métricas sintetizadas da origem observada e filtrar a aquisição';
  await office.goto(host(operator) + '/backoffice/operations?org=' + customer.orgId);
  await office.getByRole('button', { name: 'Jornada avulsa', exact: true }).click();
  const metrics = office.getByRole('region', { name: 'Funil da jornada avulsa' });
  await expect(metrics.getByText('Nenhuma atividade registrada para esta origem no período.', { exact: true })).toBeVisible();
  await metrics.getByLabel('Origem dos dados', { exact: true }).selectOption('synthetic');
  const accepted = metrics.locator('dl div').filter({ hasText: 'Entregas aceitas pelo cliente' });
  const captured = metrics.locator('dl div').filter({ hasText: 'Bruto capturado' });
  await expect(accepted.locator('dd')).toHaveText('1');
  await expect(captured.locator('dd')).toHaveText(/^R\$\s100,00$/u);
  await metrics.getByLabel('Caminho da contratação', { exact: true }).selectOption('selection');
  await expect(accepted.locator('dd')).toHaveText('0');
  await expect(captured.locator('dd')).toHaveText(/^R\$\s0,00$/u);
  checks.push('operator_filters_populations_and_simulations_without_inflating_observed_use');

  step = 'Salvar a preferência e voltar ao pedido';
  await client.goto(host(customer) + '/app/onboarding?step=preferences');
  const setting = client.getByRole('checkbox', { name: 'Mostrar sugestões de ajuda humana e de prática após um atendimento' });
  await expect(setting).toBeChecked();
  await setting.uncheck();
  await command(client, '/api/me/onboarding', 'PUT', client.getByRole('button', { name: 'Salvar e sair', exact: true }));
  await expect(client).toHaveURL(/\/app\/today$/u);
  const [suggestion] = await Promise.all([
    client.waitForResponse(res => new URL(res.url()).pathname === '/api/me/practice/after-service/' + order.id),
    client.goto(serviceClient),
  ]);
  assert.deepEqual(await suggestion.json(), { suggestion: null });
  await expect(client.getByText('DEPOIS DA AVALIAÇÃO HUMANA', { exact: true })).toHaveCount(0);
  await expect(panel(client).getByRole('button', { name: 'Editar avaliação', exact: true })).toBeVisible();
  checks.push('practice_preference_persists_without_affecting_review');

  step = 'Retirar relato e versões após o expurgo ao voltar à aba';
  await office.goto(host(operator) + '/backoffice/marketplace/reputation?status=resolved&report=' + reportId);
  await expect(evidence.getByText(reportText, { exact: true })).toBeVisible();
  await changeVisibility(office, true);
  const scope = { orgId: customer.orgId, userId: customer.userId };
  const manifest = await privacyPlan(f.db, f.storage, scope);
  await applyPrivacy(f.db, f.storage, scope, manifest.fingerprint);
  const [again] = await Promise.all([
    office.waitForResponse(res => new URL(res.url()).pathname === moderation && res.request().method() === 'GET'),
    changeVisibility(office, false),
  ]);
  assert.equal(again.status(), 404);
  await expect(evidence.getByText(reportText, { exact: true })).toHaveCount(0);
  await expect(evidence.getByText(reply, { exact: true })).toHaveCount(0);
  await visitor.reload();
  await expect(publicPanel().getByText('Nenhuma avaliação publicada.', { exact: true })).toBeVisible();
  checks.push('moderation_and_public_projection_refresh_after_erasure');

  assert.deepEqual(errors, []);
  await mkdir(resolve('.data'), { recursive: true });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await writeFile(resolve('.data/av16-marketplace-quality-results.json'), JSON.stringify({
    phase: 'AV16', head, syntheticOnly: true, checks, pageErrors: errors, ok: true,
  }, null, 2));
  process.stdout.write(`AV16 Chromium: ${checks.length} critérios de reputação, curadoria e funil passaram.\n`);
} catch (cause) {
  process.stderr.write(step + ' · ' + scrub(cause instanceof Error ? cause.message : String(cause)) + '\n');
  process.exitCode = 1;
} finally {
  await browser?.close();
  await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
  if (previousOrigin === undefined) delete process.env.MATRACA_AVULSO_METRIC_ORIGIN;
  else process.env.MATRACA_AVULSO_METRIC_ORIGIN = previousOrigin;
}
