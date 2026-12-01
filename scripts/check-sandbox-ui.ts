import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, expect, type BrowserContext, type Page, type Request, type Response } from '@playwright/test';
import { nextMonth } from '../server/billing-preview.js';
import type { EvaluationCriterion, EvaluationReport } from '../server/evaluation/provider.js';
import { createDatabase } from '../server/db.js';
import { localDatabaseConnection } from '../server/local-database-config.js';
import type { MarketplaceOrder, MarketplaceOrderPage } from '../server/marketplace-order-contract.js';
import { marketplaceExampleEmails, marketplaceExamplesKey, type MarketplaceExamples } from './marketplace-example-data.js';
import { sandboxPaths } from './sandbox-paths.js';
import { firstPasswordLogin, redactIdentitySecrets } from './password-ui-fixture.js';

const port = 3020;
const runnerName = process.env.GITHUB_ACTIONS === 'true' ? process.env.MATRACA_E2E_SANDBOX_NAME : undefined;
const name = runnerName ?? `persist_${randomUUID().slice(0, 8)}`;
const { storage: folder, domainSuffix } = sandboxPaths(name);
const legacy = resolve('.data', 'sandboxes', name);
const legacyMarker = resolve(legacy, 'preserve.txt');
const direct = `http://${domainSuffix}:${port}`;
const partner = `http://parceiro.${domainSuffix}:${port}`;
const office = `http://backoffice.${domainSuffix}:${port}`;
const mailbox = resolve(folder, 'mailbox');
const command = ['--import', 'tsx', 'scripts/sandbox.ts'];
const run = promisify(execFile);
const reset = ['reset', '--name', name, '--confirm', name];
let service: ChildProcess | undefined;
let exited: Promise<unknown> | undefined;
let output = '';

async function start({ examples = false, marketplace = false } = {}) {
  output = '';
  const flags = [...(examples ? ['--examples'] : []), ...(marketplace ? ['--marketplace'] : [])];
  service = spawn(process.execPath, [...command, 'start', '--name', name, '--port', String(port), ...flags], {
    env: { ...process.env, EVALUATION_PROVIDER: 'mock' },
  });
  for (const pipe of [service.stdout, service.stderr]) pipe?.on('data', chunk => { output += String(chunk); });
  exited = new Promise((done, reject) => {
    service?.once('exit', done);
    service?.once('error', reject);
  });
  await expect.poll(async () => {
    if (service?.exitCode !== null) throw new Error(output);
    try {
      const response = await fetch(`${direct}/api/context`);
      return response.ok && (await response.json()).org?.slug === 'matraca';
    } catch { return false; }
  }, { timeout: 45_000 }).toBe(true);
}

async function stop() {
  if (!service) return;
  if (service.exitCode === null) service.kill('SIGTERM');
  await exited;
  service = undefined;
}

async function login(page: Page, base: string, email: string) {
  await firstPasswordLogin(page, base, email, mailbox);
}

async function data(page: Page, base: string, endpoint: string) {
  const response = await page.request.get(`${base}${endpoint}`);
  assert.equal(response.status(), 200, endpoint);
  return await response.json();
}

function marketplaceManifest() {
  const line = output.match(/^\{"marketplaceExamples":.+\}$/m)?.[0];
  assert.ok(line, 'O sandbox deve identificar as compras do marketplace.');
  const result = JSON.parse(line) as MarketplaceExamples;
  assert.equal(result.unavailable, undefined);
  assert.deepEqual(result.marketplaceExamples.map(({ service, origin }) => `${service}:${origin}`).sort(), [
    'development_mentoring:offer', 'development_mentoring:selection', 'human_review:offer', 'human_review:selection',
    'private_lesson:offer', 'private_lesson:selection',
  ]);
  assert.equal(new Set(result.marketplaceExamples.map(receipt => receipt.orderId)).size, 6);
  return result.marketplaceExamples;
}

async function marketSnapshot(examples: MarketplaceExamples['marketplaceExamples'],
  pages: Record<keyof typeof marketplaceExampleEmails, Page>, partnerPage: Page, navigate = false,
) {
  const groups = [
    { persona: 'client', side: 'client', origin: 'selection' },
    { persona: 'mentor', side: 'mentor', origin: 'offer' },
    { persona: 'dual', side: 'client', origin: 'offer' },
    { persona: 'dual', side: 'mentor', origin: 'selection' },
  ] as const;
  const byId = new Map<string, Pick<MarketplaceOrder, 'source' | 'finance' | 'booking'>>();
  for (const group of groups) {
    const page = pages[group.persona];
    const identity = await data(page, direct, '/api/auth/session');
    assert.equal(identity.user.email, marketplaceExampleEmails[group.persona]);
    const listPath = group.side === 'client' ? '/app/services' : '/mentor/services';
    if (navigate) {
      if (group.persona === 'dual' && group.side === 'mentor') {
        await page.getByRole('navigation', { name: 'Navegação do seu espaço' })
          .getByRole('link', { name: 'Área de mentor', exact: true }).click();
        await expect(page).toHaveURL(`${direct}/mentor`);
        await page.getByRole('navigation', { name: 'Navegação do mentor' })
          .getByRole('link', { name: 'Atendimentos', exact: true }).click();
      } else {
        await page.goto(direct + listPath);
      }
      await expect(page).toHaveURL(direct + listPath);
      await expect(page.getByRole('heading', { name: group.side === 'client' ? 'Meus serviços' : 'Meus atendimentos' })).toBeVisible();
    }
    const pageData: MarketplaceOrderPage = await data(page, direct, `/api/marketplace/me/orders?side=${group.side}`);
    const expected = examples.filter(example => example.origin === group.origin);
    assert.deepEqual(pageData.orders.map(order => order.id).sort(), expected.map(example => example.orderId).sort());
    for (const example of expected) {
      const { order }: { order: MarketplaceOrder } = await data(page, direct, `/api/marketplace/orders/${example.orderId}`);
      assert.equal(order.serviceType, example.service);
      assert.equal(order.source.kind, example.origin);
      assert.equal(order.viewer, group.side);
      assert.equal(order.simulated, true);
      assert.equal(order.status, 'awaiting_inputs');
      assert.equal(order.paymentStatus, 'approved');
      assert.equal(order.events.filter(event => event.kind === 'activated').length, 1);
      assert.equal(order.booking?.status ?? null, example.service === 'human_review' ? null : 'confirmed');
      if (navigate) await expect(page.locator(`main h2 a[href="${listPath}/${order.id}"]`)).toBeVisible();
      const snapshot = { source: order.source, finance: order.finance, booking: order.booking };
      if (byId.has(order.id)) assert.deepEqual(snapshot, byId.get(order.id));
      byId.set(order.id, snapshot);
    }
    if (navigate && !(group.persona === 'dual' && group.side === 'mentor')) {
      const preview = {
        client: { service: 'human_review', heading: 'Avaliação humana' },
        mentor: { service: 'private_lesson', heading: 'Aula particular' },
        dual: { service: 'development_mentoring', heading: 'Programa de desenvolvimento' },
      }[group.persona];
      const detail = expected.find(example => example.service === preview.service);
      assert.ok(detail);
      await page.locator(`main h2 a[href="${listPath}/${detail.orderId}"]`).click();
      await expect(page).toHaveURL(`${direct}${listPath}/${detail.orderId}`);
      await expect(page.getByRole('heading', { name: preview.heading, exact: true })).toBeVisible();
    }
    if (navigate) assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  }
  const unauthorized = await partnerPage.request.get(`${partner}/api/marketplace/orders/${examples[0].orderId}`);
  assert.equal(unauthorized.status(), 404);
  assert.equal((await partnerPage.request.get(`${partner}/api/marketplace/capabilities`)).status(), 403);
  const bookings = [...byId.values()].flatMap(entry => entry.booking ? [entry.booking] : []);
  assert.equal(new Set(bookings.map(booking => booking.id)).size, 4);
  const db = createDatabase(localDatabaseConnection('runtime', folder));
  try {
    const { rows: [counts] } = await db.query(`SELECT
      (SELECT count(*)::int FROM marketplace_orders) AS orders,
      (SELECT count(*)::int FROM marketplace_money_entries WHERE kind='capture') AS captures,
      (SELECT count(*)::int FROM marketplace_bookings WHERE status='confirmed') AS bookings`);
    assert.deepEqual(counts, { orders: 6, captures: 6, bookings: 4 });
  } finally {
    await db.close();
  }
  return [...byId].sort(([left], [right]) => left.localeCompare(right));
}

async function openSnapshotPage(page: Page, url: string, endpoint: string, stage: string) {
  const destination = new URL(url);
  const expectedPaths = new Set([destination.pathname, '/api/context', '/api/auth/session', endpoint]);
  const traffic: { path: string; status: number | 'failed' }[] = [];
  let observed = 0;
  function record(resource: string, status: number | 'failed') {
    const { origin, pathname } = new URL(resource);
    if (origin !== destination.origin || (!expectedPaths.has(pathname) && !pathname.startsWith('/assets/'))) return;
    observed++;
    traffic.push({ path: pathname, status });
    if (traffic.length > 20) traffic.shift();
  }
  const onResponse = (response: Response) => record(response.url(), response.status());
  const onRequestFailed = (request: Request) => record(request.url(), 'failed');

  async function waitForGet(path: string) {
    const resource = new URL(path, url).href;
    const response = await page.waitForResponse(candidate => candidate.url() === resource
      && candidate.request().method() === 'GET', { timeout: 20_000 }).catch(() => {
      throw new Error(`${stage}: o navegador não recebeu GET ${path} na rota ${new URL(page.url()).pathname}.`);
    });
    assert.equal(response.status(), 200, `${stage}: GET ${path}`);
    return response;
  }

  async function navigate() {
    const document = await page.goto(url, { waitUntil: 'domcontentloaded' });
    assert.equal(document?.status(), 200, `${stage}: documento ${destination.pathname}`);
    assert.ok(document?.headers()['content-type']?.startsWith('text/html'), `${stage}: documento HTML ${destination.pathname}`);
  }

  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);
  try {
    const [, response] = await Promise.all([waitForGet('/api/auth/session'), waitForGet(endpoint), navigate()]);
    await expect(page, stage).toHaveURL(url);
    return await response.json().catch(() => { throw new Error(`${stage}: GET ${endpoint} retornou JSON inválido.`); });
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : stage}\nTráfego observado (${observed}): ${JSON.stringify(traffic)}`, { cause: error });
  } finally {
    page.off('response', onResponse);
    page.off('requestfailed', onRequestFailed);
  }
}

async function assess(page: Page, url: string, objective: string) {
  await page.goto(url);
  await page.locator('#recording-objective').fill(objective);
  await page.getByLabel('Selecionar gravação', { exact: true }).setInputFiles(
    fileURLToPath(new URL('../tests/fixtures/media/media-recorder.webm', import.meta.url)),
  );
  const upload = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/recordings'));
  await page.getByRole('button', { name: 'Salvar gravação', exact: true }).click();
  const saved = await upload;
  assert.equal(saved.status(), 201);
  await page.getByRole('button', { name: 'Solicitar avaliação', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Relatório simulado', exact: true })).toBeVisible();
  return (await saved.json()).recording.id as string;
}

const browser = await chromium.launch({ channel: 'chromium', headless: true });
try {
  await mkdir(legacy, { recursive: true, mode: 0o700 });
  await writeFile(legacyMarker, 'histórico sintético', { flag: 'wx', mode: 0o600 });
  await start({ examples: true });
  assert.ok(output.includes(`Caixa de e-mail local: ${mailbox}`));
  assert.ok(!output.includes('"marketplaceExamples"'));
  const ids = JSON.parse(output.match(/^\{"orderId".+\}$/m)?.[0] ?? '{}');
  for (const key of ['orderId', 'evaluationId', 'recordingId', 'mentoringId', 'invoiceId']) assert.ok(ids[key], key);
  const seedEvaluationPath = `/api/evaluations/${ids.evaluationId}`;
  await assert.rejects(run(process.execPath, [...command, 'reset', '--name', name, '--confirm', 'outro']), /confirme o nome exato/);
  await assert.rejects(run(process.execPath, [...command, ...reset]), /está em execução/);
  const viewport = { width: 390, height: 844 };
  let context = await browser.newContext({ viewport });
  const errors: string[] = [];
  const observeErrors = (target: BrowserContext) => target.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  observeErrors(context);
  let directPage = await context.newPage();
  await directPage.goto(direct);
  const skipLink = directPage.getByRole('link', { name: 'Ir para o conteúdo' });
  await expect(skipLink).toBeAttached();
  await directPage.keyboard.press('Tab');
  await expect(skipLink).toBeFocused();
  await directPage.keyboard.press('Enter');
  await expect(directPage.locator('main#conteudo')).toBeFocused();
  let partnerPage = await context.newPage(), officePage = await context.newPage();
  await login(directPage, direct, 'aluno2@matraca.test');
  await login(partnerPage, partner, 'aluno2@parceiro.test');
  await login(officePage, office, 'operador@matraca.test');
  const partnerId = (await data(partnerPage, partner, '/api/context')).org.id;

  async function snapshot(stage: string) {
    await directPage.goto(`${direct}/app/store`);
    await expect(directPage.getByRole('heading', { name: 'Continue sua próxima conversa.' }).first()).toBeVisible();
    await directPage.getByRole('button', { name: 'Meus pedidos', exact: true }).click();
    await expect(directPage.getByText('Pacote de prática · 10 créditos', { exact: true })).toBeVisible();
    const { evaluation } = await openSnapshotPage(partnerPage, `${partner}/app/evaluations/${ids.evaluationId}`,
      `/api/evaluations/${ids.evaluationId}`, stage);
    assert.equal(evaluation.id, ids.evaluationId, stage);
    assert.equal(evaluation.status, 'completed', stage);
    assert.equal(evaluation.simulated, true, stage);
    await expect(partnerPage.getByRole('heading', { name: 'Relatório simulado', exact: true }), stage).toBeVisible();
    await expect.poll(() => partnerPage.locator('.evaluation-player video').evaluate((video: HTMLVideoElement) => video.duration)).toBeGreaterThan(0);
    await partnerPage.locator('.evaluation-player video').evaluate((video: HTMLVideoElement) => { video.muted = true; return video.play(); });
    await expect.poll(() => partnerPage.locator('.evaluation-player video').evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(0);
    const media = await partnerPage.request.get(`${partner}/api/recordings/${ids.recordingId}/media`, { headers: { Range: 'bytes=0-99' } });
    assert.equal(media.status(), 206);
    const mediaHash = createHash('sha256').update(await media.body()).digest('hex');
    const portal = await data(partnerPage, partner, '/api/journey');
    const orders = await data(directPage, direct, `/api/commerce/orders/${ids.orderId}`);
    const invoice = await data(officePage, office, `/api/backoffice/billing/orgs/${partnerId}/invoices/${ids.invoiceId}`);
    assert.equal(orders.order.status, 'paid');
    assert.equal(invoice.invoice.id, ids.invoiceId);
    const directAccount = await data(directPage, direct, '/api/auth/session');
    const partnerAccount = await data(partnerPage, partner, '/api/auth/session');
    const officeAccount = await data(officePage, office, '/api/auth/session');
    const wallet = await data(directPage, direct, '/api/wallet');
    assert.notEqual(directAccount.user.id, partnerAccount.user.id);
    assert.equal(officeAccount.org.kind, 'backoffice');
    assert.ok(officeAccount.user.roles.includes('operator'));
    const { orgs } = await openSnapshotPage(officePage, `${office}/backoffice/billing`, '/api/backoffice/orgs', stage);
    assert.ok(orgs.some((org: { id: string; kind: string }) => org.id === partnerId && org.kind === 'partner'), stage);
    await expect(officePage.getByRole('heading', { name: 'Uma conta que faz sentido.', exact: true }), stage).toBeVisible();
    const organization = officePage.getByRole('combobox', { name: 'Organização parceira', exact: true });
    await expect(organization.locator(`option[value="${partnerId}"]`)).toHaveCount(1);
    await organization.selectOption(partnerId);
    await officePage.getByRole('button', { name: 'Faturas', exact: true }).click();
    const total = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(invoice.invoice.totalCents / 100);
    await expect(officePage.getByText(total, { exact: true })).toBeVisible();
    for (const page of [directPage, partnerPage, officePage]) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }
    return { directAccount, partnerAccount, officeAccount, wallet, portal, order: orders.order, invoice: invoice.invoice, mediaHash };
  }

  const administration = await browser.newContext();
  const administrator = await administration.newPage();
  await login(administrator, partner, 'admin@parceiro.test');
  const invitation = await administrator.request.post(`${partner}/api/education/people`, {
    headers: { 'x-matraca-request': '1' },
    data: { name: 'Docente pendente de teste', email: 'pendente@exemplo.test', roles: ['teacher'] },
  });
  assert.equal(invitation.status(), 201);
  const pendingTeacher = (await invitation.json()).person;
  assert.equal(pendingTeacher.teacherProfile.approvalStatus, 'pending');
  assert.deepEqual(pendingTeacher.schoolIds, []);
  const before = await snapshot('Antes de reiniciar o sandbox');
  const sessionCookieFingerprint = async (target: BrowserContext) => createHash('sha256').update(JSON.stringify(
    (await target.cookies()).filter(cookie => cookie.name === 'matraca_session')
      .sort((a, b) => a.domain.localeCompare(b.domain) || a.path.localeCompare(b.path)),
  )).digest('hex');
  const cookiesBeforeRestart = await sessionCookieFingerprint(context);
  const storageState = await context.storageState();
  // Reuse the session in a fresh network context after restarting the service.
  await context.close();
  await stop();
  assert.equal(await fetch(`${direct}/api/health`).then(() => true, () => false), false);
  await start({ marketplace: true });
  context = await browser.newContext({ viewport, storageState });
  observeErrors(context);
  assert.equal(await sessionCookieFingerprint(context), cookiesBeforeRestart, 'O novo contexto conserva as sessões do navegador');
  directPage = await context.newPage();
  partnerPage = await context.newPage();
  officePage = await context.newPage();
  const after = await snapshot('Depois de reiniciar o sandbox');
  assert.deepEqual(after, before);

  const examples = marketplaceManifest();
  const marketplaceContexts = {
    client: await browser.newContext({ viewport }),
    mentor: await browser.newContext(),
    dual: await browser.newContext({ viewport }),
  };
  const marketplacePages = {
    client: await marketplaceContexts.client.newPage(),
    mentor: await marketplaceContexts.mentor.newPage(),
    dual: await marketplaceContexts.dual.newPage(),
  };
  for (const [persona, email] of Object.entries(marketplaceExampleEmails)) {
    const page = marketplacePages[persona as keyof typeof marketplacePages];
    page.on('pageerror', error => errors.push(error.message));
    await login(page, direct, email);
  }
  await expect(marketplacePages.mentor).toHaveURL(`${direct}/mentor`);
  await expect(marketplacePages.dual).toHaveURL(`${direct}/app/today`);

  const initialMarketplace = await marketSnapshot(examples, marketplacePages, partnerPage, true);
  const marketplaceState = {
    client: await marketplaceContexts.client.storageState(),
    mentor: await marketplaceContexts.mentor.storageState(),
    dual: await marketplaceContexts.dual.storageState(),
  };
  // Model a process interrupted after the last checkout activated, before it recorded the receipt.
  const interrupted = createDatabase(localDatabaseConnection('runtime', folder));
  try {
    const checkpoint = await interrupted.query('UPDATE app_metadata SET value=$2 WHERE key=$1 AND value=$3::jsonb', [
      marketplaceExamplesKey, { marketplaceExamples: examples.slice(0, -1) }, { marketplaceExamples: examples },
    ]);
    assert.equal(checkpoint.rowCount, 1);
  } finally {
    await interrupted.close();
  }
  await Promise.all(Object.values(marketplaceContexts).map(context => context.close()));
  await context.close();
  await stop();
  assert.equal(await fetch(`${direct}/api/health`).then(() => true, () => false), false);
  await start({ marketplace: true });
  assert.deepEqual(marketplaceManifest(), examples);
  assert.ok(output.includes('Avaliações: mock.'));
  context = await browser.newContext({ viewport, storageState });
  observeErrors(context);
  directPage = await context.newPage();
  partnerPage = await context.newPage();
  officePage = await context.newPage();
  assert.equal(await sessionCookieFingerprint(context), cookiesBeforeRestart);

  const restartedClient = await browser.newContext({ viewport, storageState: marketplaceState.client });
  const restartedMentor = await browser.newContext({ storageState: marketplaceState.mentor });
  const restartedDual = await browser.newContext({ viewport, storageState: marketplaceState.dual });
  const restarted = await marketSnapshot(examples, {
    client: await restartedClient.newPage(), mentor: await restartedMentor.newPage(), dual: await restartedDual.newPage(),
  }, partnerPage);
  assert.deepEqual(restarted, initialMarketplace);
  await Promise.all([restartedClient.close(), restartedMentor.close(), restartedDual.close()]);
  process.stdout.write('AV17: três serviços por oferta e proposta, conta dupla, isolamento do parceiro e seis recibos com quatro reservas preservados.\n');

  const demoMonth = nextMonth(after.invoice.consumptionMonth);
  const operationsPath = `/api/backoffice/ops/${partnerId}`;
  const { policy } = await data(officePage, office, operationsPath);
  const headers = { 'x-matraca-request': '1' };
  const advanced = await officePage.request.put(`${office}${operationsPath}/policy`, {
    headers, data: { expectedRevision: policy.revision, config: { ...policy.config, clockOverride: `${nextMonth(demoMonth)}-02T12:00:00Z` } },
  });
  assert.equal(advanced.status(), 200);
  const billingPath = `/api/backoffice/billing/orgs/${partnerId}`;
  const statement = await data(officePage, office, `${billingPath}/preview?month=${demoMonth}`);
  assert.equal(statement.closedInvoiceId, null);
  assert.equal(statement.closureAvailable, true);
  assert.ok(Date.parse(statement.preview.cutoff) > Date.now());
  const closeMonth = (month: string) => officePage.request.post(`${office}${billingPath}/close`, { headers, data: { month } });
  const demonstration = await closeMonth(demoMonth);
  assert.equal(demonstration.status(), 201, await demonstration.text());
  const { invoice, replay } = await demonstration.json();
  assert.equal(replay, false);
  assert.equal(invoice.consumptionMonth, demoMonth);
  assert.notEqual(invoice.id, after.invoice.id);
  const seedReplay = await closeMonth(after.invoice.consumptionMonth);
  assert.equal(seedReplay.status(), 200, await seedReplay.text());
  assert.deepEqual(await seedReplay.json(), { invoice: after.invoice, replay: true });

  const currentTeacher = (await data(administrator, partner, `/api/education/people/${pendingTeacher.id}`)).person;
  assert.equal(currentTeacher.teacherProfile.approvalStatus, 'pending');
  assert.deepEqual(currentTeacher.schoolIds, []);
  await administration.close();
  await mkdir(resolve('.data'), { recursive: true });
  await partnerPage.screenshot({ path: resolve('.data/phase14-sandbox-media.png'), fullPage: true });
  await officePage.screenshot({ path: resolve('.data/phase14-sandbox-invoice.png'), fullPage: true });
  await officePage.goto(`${office}/backoffice?org=${partnerId}`);
  await officePage.getByRole('tab', { name: 'Preferências' }).click();
  await officePage.getByRole('checkbox', { name: /Seguir todas as etapas/ }).check();
  await officePage.getByRole('button', { name: 'Salvar preferências', exact: true }).click();
  await expect(officePage.getByText('Preferências salvas para esta organização.', { exact: true })).toBeVisible();

  const sameEmail = await browser.newContext({ viewport: { width: 1280, height: 880 } });
  sameEmail.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  const anaDirect = await sameEmail.newPage(), anaPartner = await sameEmail.newPage();
  await login(anaDirect, direct, 'ana@exemplo.test');
  await login(anaPartner, partner, 'ana@exemplo.test');
  const directIdentity = await data(anaDirect, direct, '/api/auth/session');
  const partnerIdentity = await data(anaPartner, partner, '/api/auth/session');
  assert.equal(directIdentity.user.email, partnerIdentity.user.email);
  assert.notEqual(directIdentity.user.id, partnerIdentity.user.id);
  await expect(anaDirect).toHaveURL(`${direct}/app/today`);
  await anaDirect.goto(`${direct}/app/journey`);
  await anaDirect.getByLabel('Profissão ou atividade', { exact: true }).fill('Analista de projetos');
  await anaDirect.getByLabel('Experiência em apresentações').selectOption('intermediate');
  await anaDirect.getByLabel('Objetivo 1', { exact: true }).fill('Concluir uma proposta com um pedido claro.');
  await anaDirect.getByRole('radio', { name: /Conhecer meu ponto de partida/ }).check();
  await anaDirect.getByRole('button', { name: 'Salvar meu perfil' }).click();
  await expect(anaDirect.getByRole('heading', { name: 'Analista de projetos' })).toBeVisible();
  const diagnosticRecording = await assess(anaDirect, `${direct}/app/recordings?purpose=diagnostic`, 'Diagnóstico da conta direta');
  await anaDirect.goto(`${direct}/app/journey`);
  await expect(anaDirect.getByRole('heading', { name: 'Prioridades do diagnóstico simulado.' })).toBeVisible();

  const partnerJourney = await data(anaPartner, partner, '/api/journey');
  assert.equal(partnerJourney.strictJourney, true);
  assert.equal(partnerJourney.diagnostic.evaluationId, null);
  const { courseId } = partnerJourney.courses[0];
  const course = await data(anaPartner, partner, `/api/courses/${courseId}`);
  const [first, second] = course.document.modules[0].units;
  await anaPartner.goto(`${partner}/app/courses/${courseId}?unit=${second.id}`);
  await expect(anaPartner.getByRole('heading', { name: 'Conclua as etapas anteriores para avançar.' })).toBeVisible();
  await anaPartner.goto(`${partner}/app/courses/${courseId}?unit=${first.id}`);
  const study = anaPartner.locator('.course-study-panel');
  await expect(study.getByRole('checkbox')).toHaveCount(first.checklist.length);
  for (const checkbox of await study.getByRole('checkbox').all()) await checkbox.check();
  await study.getByRole('button', { name: 'Concluir estudo e preparar a prática' }).click();
  const practice = study.getByRole('link', { name: 'Gravar ou enviar minha prática' });
  await expect(practice).toBeVisible();
  const partnerRecording = await assess(anaPartner, new URL((await practice.getAttribute('href'))!, partner).href, 'Aula na conta parceira');
  assert.equal((await data(anaPartner, partner, '/api/journey')).courses[0].completedUnits, 1);
  assert.equal((await data(anaDirect, direct, '/api/journey')).courses[0].completedUnits, 0);
  assert.equal((await data(anaDirect, direct, '/api/wallet')).wallet.balance, 0);
  assert.equal((await data(anaPartner, partner, '/api/wallet')).wallet.balance, first.studyCreditGrant);
  assert.equal((await anaDirect.request.get(`${direct}/api/recordings/${partnerRecording}/media`)).status(), 404);
  assert.equal((await anaPartner.request.get(`${partner}/api/recordings/${diagnosticRecording}/media`)).status(), 404);
  assert.equal((await anaPartner.request.get(`${partner}${seedEvaluationPath}`)).status(), 403);
  assert.equal((await fetch(`${partner}${seedEvaluationPath}`)).status, 401);
  assert.equal((await anaPartner.request.get(`${partner}/api/commerce/orders/${ids.orderId}`)).status(), 404);
  assert.equal((await anaDirect.request.get(`${direct}/api/billing/invoices/${ids.invoiceId}`)).status(), 403);
  const groups = (await data(anaPartner, partner, '/api/gamification')).groups;
  assert.ok(groups.length);
  assert.equal((await anaDirect.request.get(`${direct}/api/gamification/leaderboard?groupId=${groups[0].id}`)).status(), 404);
  await anaDirect.goto(`${direct}/app/journey`);
  await anaDirect.getByRole('button', { name: 'Sair da conta' }).first().click();
  await expect(anaDirect).toHaveURL(/\/login$/);
  assert.equal((await anaDirect.request.get(`${direct}/api/auth/session`)).status(), 401);
  assert.equal((await data(anaPartner, partner, '/api/auth/session')).user.id, partnerIdentity.user.id);
  await sameEmail.close();

  const faculty = await browser.newContext();
  faculty.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  const teacher = await faculty.newPage();
  await login(teacher, partner, 'professor1@parceiro.test');
  await teacher.goto(`${partner}/teacher/mentoring`);
  await teacher.getByRole('searchbox', { name: 'Buscar aluno por nome ou e-mail' }).fill('aluno2@parceiro.test');
  await teacher.getByRole('button', { name: 'Acompanhar Bruno Lima' }).click();
  await teacher.getByRole('button', { name: 'Mentorias', exact: true }).click();
  await teacher.getByRole('button', { name: 'Ver gravação de referência' }).click();
  let dialog = teacher.getByRole('dialog');
  await expect(dialog.getByText('Relatório original da IA · simulação')).toBeVisible();
  await dialog.getByRole('button', { name: 'Fechar janela' }).click();
  await teacher.getByRole('button', { name: 'Avaliações e gravações' }).click();
  const { evaluation: seededEvaluation } = await data(teacher, partner, seedEvaluationPath);
  const seededAttempt = teacher.locator('.mentoring-card').filter({ has: teacher.getByRole('heading', { name: seededEvaluation.objective, exact: true }) });
  await seededAttempt.getByRole('button', { name: 'Revisar gravação' }).click();
  dialog = teacher.getByRole('dialog');
  const summary = 'Faça uma pausa depois da mensagem principal.';
  const note = 'Observe a transição depois da abertura.';
  await dialog.getByLabel('Apreciação geral').fill(summary);
  await dialog.getByLabel('Observação', { exact: true }).fill(note);
  await dialog.getByLabel('Início do trecho (segundos)').fill('0');
  await dialog.getByLabel('Fim do trecho (segundos)').fill('0.2');
  await dialog.getByRole('button', { name: 'Registrar revisão humana' }).click();
  await expect(dialog).toHaveCount(0);

  type ReviewDetail = { simulated: boolean; provider: 'mock' | 'openai'; criteria: EvaluationCriterion[] | null; report: EvaluationReport | null; mediaAvailable: boolean };
  async function substituteReviewDetail(transform: (evaluation: ReviewDetail) => ReviewDetail, times = 1) {
    await teacher.route(`${partner}${seedEvaluationPath}`, async route => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const body = await response.json();
      await route.fulfill({ response, json: { evaluation: transform(body.evaluation) } });
    }, { times });
  }

  await teacher.getByRole('button', { name: 'Revisões humanas', exact: true }).click();
  const savedReview = teacher.locator('.mentoring-card').filter({ hasText: summary });
  const openReview = savedReview.getByRole('button', { name: 'Ver observações e trechos' });
  const editReview = savedReview.getByRole('button', { name: 'Adicionar correção' });
  const closeReview = dialog.getByRole('button', { name: 'Fechar janela' });
  const seekReview = dialog.getByRole('button', { name: /^Ir para / });
  await openReview.click();
  await expect(dialog.getByText(note, { exact: true })).toBeVisible();
  await expect(seekReview).toBeVisible();
  await closeReview.click();

  await substituteReviewDetail(evaluation => {
    assert.ok(evaluation.report);
    const report: EvaluationReport = {
      ...evaluation.report, provider: 'openai', simulated: false, limitations: ['Relatório sintético do teste.'],
      usage: {
        mediaMicroseconds: evaluation.report.usage.mediaMicroseconds, estimatedProviderCostCents: null,
        calls: [{ stage: 'report', model: 'fixture', requestId: null, httpStatus: 200, inputTokens: null, outputTokens: null,
          audioInputTokens: null, cachedInputTokens: null, durationMs: 1 }],
      },
    };
    return { ...evaluation, simulated: false, provider: 'openai', report, mediaAvailable: false };
  }, 2);
  await openReview.click();
  await expect(dialog.getByText('Relatório original da IA · OpenAI', { exact: true })).toBeVisible();
  await expect(dialog.getByText(note, { exact: true })).toBeVisible();
  await expect(dialog.locator('audio, video')).toHaveCount(0);
  await expect(seekReview).toHaveCount(0);
  await closeReview.click();

  await editReview.click();
  await expect(dialog.getByLabel('Apreciação geral')).toHaveValue(summary);
  await expect(dialog.getByRole('button', { name: 'Registrar revisão humana' })).toBeEnabled();
  await expect(dialog.getByText('Trecho registrado: 0.000s – 0.200s', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('Início do trecho (segundos)')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Usar instante atual como início' })).toHaveCount(0);
  await closeReview.click();

  await substituteReviewDetail(evaluation => ({ ...evaluation, criteria: null, report: null, mediaAvailable: false }), 3);
  await openReview.click();
  await expect(dialog.getByText('Relatório original indisponível.', { exact: true })).toBeVisible();
  await expect(dialog.getByText(summary, { exact: true })).toBeVisible();
  await expect(dialog.getByText(note, { exact: true })).toBeVisible();
  await expect(dialog.locator('audio, video')).toHaveCount(0);
  await expect(seekReview).toHaveCount(0);
  await closeReview.click();

  await editReview.click();
  await expect(dialog.getByText(note, { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Registrar revisão humana' })).toHaveCount(0);
  await closeReview.click();
  await teacher.getByRole('button', { name: 'Avaliações e gravações' }).click();
  await seededAttempt.getByRole('button', { name: 'Revisar gravação' }).click();
  await expect(dialog.getByText('Uma nova revisão exige o relatório e os critérios originais.', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Registrar revisão humana' })).toHaveCount(0);
  await closeReview.click();

  await partnerPage.goto(`${partner}/app/mentoring`);
  const task = partnerPage.locator('.mentoring-card').filter({ has: partnerPage.getByRole('heading', { name: 'Praticar uma abertura em uma frase' }) });
  await task.getByRole('button', { name: 'Atualizar progresso' }).click();
  dialog = partnerPage.getByRole('dialog');
  await dialog.getByLabel('Estado').selectOption('completed');
  await dialog.getByLabel('Como foi a prática?').fill('Fiz a pausa antes de apresentar o exemplo.');
  await dialog.getByRole('button', { name: 'Salvar atualização' }).click();
  await expect(dialog).toHaveCount(0);
  const objective = 'Nova tentativa depois da mentoria';
  await assess(partnerPage, `${partner}/app/recordings`, objective);
  await teacher.getByRole('button', { name: 'Plano individual' }).click();
  await teacher.getByRole('button', { name: 'Histórico e respostas' }).click();
  await expect(teacher.getByRole('dialog').getByText('Fiz a pausa antes de apresentar o exemplo.')).toBeVisible();
  await teacher.getByRole('dialog').getByRole('button', { name: 'Fechar janela' }).click();
  await teacher.getByRole('button', { name: 'Avaliações e gravações' }).click();
  const newAttempt = teacher.locator('.mentoring-card').filter({ has: teacher.getByRole('heading', { name: objective }) });
  await newAttempt.getByRole('button', { name: 'Revisar gravação' }).click();
  await expect(teacher.getByRole('dialog').getByText('Relatório original da IA · simulação')).toBeVisible();
  await faculty.close();

  assert.deepEqual(errors, []);
  await context.close();
  await stop();
  await run(process.execPath, [...command, ...reset]);
  await assert.rejects(readdir(folder), { code: 'ENOENT' });
  assert.equal(await readFile(legacyMarker, 'utf8'), 'histórico sintético');
  process.stdout.write('J05, J08, J10, J11 e J19: diagnóstico, mentoria com nova tentativa, isolamento, persistência e reset verificados.\n');
} catch (error) {
  process.stderr.write(redactIdentitySecrets(output));
  process.stderr.write(redactIdentitySecrets(error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
} finally {
  await browser.close();
  await stop();
  await run(process.execPath, [...command, ...reset]);
  await unlink(legacyMarker).catch(() => {});
  await rmdir(legacy).catch(() => {});
}
