import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { createApp } from '../server/app.js';
import { mailboxRoot } from '../server/auth.js';
import { confirmPilotRegistration, passwordLogin, redactIdentitySecrets, syntheticPassword } from './password-ui-fixture.js';
import { testDatabaseUrl } from '../server/local-database-config.js';
import { courseDocumentSchema, emptyCourse, validatePublication, type CourseDocument } from '../server/course-model.js';
import { createDatabase } from '../server/db.js';
import { DEFAULT_BRANDING } from '../server/organizations.js';

// npm run build && npm exec tsx -- scripts/check-registration-ui.ts
// Only catalog/operator fixtures use SQL. The student, session, order, payment,
// enrollment, wallet and progress are created by real UI requests in one context.
const schema = `registration_ui_${randomUUID().replaceAll('-', '')}`;
const temporary = await mkdtemp(join(tmpdir(), 'matraca-registration-ui-'));
const control = createDatabase(testDatabaseUrl());
const url = new URL(testDatabaseUrl());
url.searchParams.set('options', `-c search_path=${schema}`);
const db = createDatabase(url.toString());
const port = 3016, base = `http://127.0.0.1:${port}`;
const originalPublicPort = process.env.APP_PUBLIC_PORT;
const identity = { email: 'primeira-jornada@example.test', name: 'Lia da primeira jornada' };
let app: Awaited<ReturnType<typeof createApp>> | undefined, browser: Browser | undefined;
let diagnosticPage: Page | undefined, verificationCode: string | undefined;
let step = 'preparar o ambiente sintético';
const pageErrors: string[] = [];
const bootstrap: { context?: number; session?: number } = {};
try {
  await control.query(`CREATE SCHEMA ${schema}`);
  const migrations = new URL('../server/migrations/', import.meta.url);
  for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
    await db.query(await readFile(new URL(file, migrations), 'utf8'));
  }
  const orgId = randomUUID(), operatorId = randomUUID(), courseId = randomUUID(), versionId = randomUUID();
  await db.query("INSERT INTO orgs(id,slug,name,kind,branding) VALUES($1,'registration-demo','Matraca','matraca',$2)", [orgId, { ...DEFAULT_BRANDING, displayName: 'Matraca', _revision: 0 }]);
  await db.query("INSERT INTO domains(hostname,org_id) VALUES('127.0.0.1',$1)", [orgId]);
  await db.query("INSERT INTO users(id,org_id,email,name,roles,status) VALUES($1,$2,'catalogo@example.test','Catálogo sintético',ARRAY['operator'],'active')", [operatorId, orgId]);
  const courseDocument: CourseDocument = {
    ...emptyCourse('Sua primeira apresentação'), catalogVisible: true,
    creditMode: 'acquisition', acquisitionCredits: 7, completionCreditGrant: 0,
    description: 'Curso sintético para verificar cadastro, compra e início da jornada.',
    modules: [{ id: 'fundamentos', title: 'Começar com clareza', introductionMarkdown: '', units: [{
      id: 'primeira-fala', title: 'Uma ideia de cada vez', kind: 'lesson', chapter: '', mode: 'content',
      bodyMarkdown: '## A intenção da sua fala\n\nEscolha uma ideia central e formule uma frase que seu público consiga recordar.',
      instructionMarkdown: 'Escreva a ideia que deseja transmitir em sua próxima apresentação.',
      checklist: ['Escolhi uma ideia central.', 'Consigo resumir minha intenção em uma frase.'],
      references: [], assetIds: [], prerequisites: [], studyCreditGrant: 2, requiresEvaluation: false,
      activity: { maximumSeconds: 30, acceptedMedia: ['audio', 'video'], scenario: 'one_on_one', criteria: [{
        id: 'clareza', title: 'Clareza', enabled: true, weight: 1, modality: 'both',
        descriptors: ['A ideia ainda precisa de foco.', 'Há uma ideia inicial.', 'A ideia está clara.', 'A ideia é clara e concisa.'],
      }] },
    }] }],
  };
  courseDocumentSchema.parse(courseDocument); assert.deepEqual(validatePublication(courseDocument), []);
  await db.query("INSERT INTO courses(id,org_id,title,status,draft) VALUES($1,$2,$3,'published',$4)", [courseId, orgId, courseDocument.title, courseDocument]);
  await db.query('INSERT INTO course_versions(id,org_id,course_id,version,document) VALUES($1,$2,$3,1,$4)', [versionId, orgId, courseId, courseDocument]);
  await db.query("INSERT INTO commerce_offers(org_id,title,kind,status,data,course_id,course_version_id,created_by) VALUES($1,'Comece sua jornada','course','published',$2,$3,$4,$5)", [orgId, { creditAmount: 7, coursePriceCents: 12990 }, courseId, versionId, operatorId]);
  assert.equal((await db.query("SELECT count(*)::int AS total FROM users WHERE 'student'=ANY(roles)")).rows[0].total, 0);
  process.env.APP_PUBLIC_PORT = String(port);
  app = await createApp({ databaseUrl: url.toString(), storageRoot: join(temporary, 'objects'), evaluationProvider: 'mock' });
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({ channel: 'chromium', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  const page = diagnosticPage = await context.newPage();
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('response', response => {
    const { origin, pathname } = new URL(response.url());
    if (origin !== base || response.request().method() !== 'GET') return;
    if (pathname === '/api/context') bootstrap.context = response.status();
    if (pathname === '/api/auth/session') bootstrap.session = response.status();
  });

  step = 'abrir o formulário de cadastro de cliente';
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: 'Acessar minha área', exact: true }).click();
  await expect(page).toHaveURL(`${base}/login`);
  await page.getByRole('link', { name: 'Criar conta de cliente', exact: true }).click();
  await expect(page).toHaveURL(`${base}/register/client`);
  await expect(page.getByRole('heading', { name: 'Encontre seu ponto de partida.', exact: true })).toBeVisible();

  step = 'preencher e enviar o cadastro de cliente';
  const form = page.locator('form.auth-form');
  const submit = form.getByRole('button', { name: 'Criar conta de cliente', exact: true });
  await expect(submit).toBeEnabled();
  const name = form.locator('input[name="name"]');
  const email = form.locator('input[name="email"]');
  const password = form.locator('input[name="password"]');
  await expect(name).toHaveAccessibleName('Como podemos chamar você?');
  await expect(email).toHaveAccessibleName('Seu e-mail');
  await expect(password).toHaveAccessibleName('Crie sua senha');
  await name.fill(identity.name);
  await email.fill(identity.email);
  await password.fill(syntheticPassword);
  await confirmPilotRegistration(page);
  const registered = page.waitForResponse(response => response.url().endsWith('/api/auth/register/client') && response.request().method() === 'POST');
  await submit.click();
  const registration = await registered;
  assert.equal(registration.status(), 202);
  const challengeId = (await registration.json()).challengeId as string;
  await expect(page).toHaveURL(new RegExp(`/verify-email\\?challengeId=${challengeId}$`));
  assert.equal((await db.query('SELECT count(*)::int AS total FROM sessions')).rows[0].total, 0);
  assert.equal((await db.query("SELECT count(*)::int AS total FROM users WHERE 'student'=ANY(roles)")).rows[0].total, 0);
  step = 'confirmar o código de cadastro';
  const mailbox = join(mailboxRoot(join(temporary, 'objects')), orgId);
  const mail = JSON.parse(await readFile(join(mailbox, `${challengeId}.json`), 'utf8')) as { code: string; link?: string };
  assert.equal(mail.link, undefined);
  verificationCode = mail.code;
  await page.getByLabel('Código de confirmação', { exact: true }).fill(verificationCode);
  await page.getByRole('button', { name: 'Confirmar e-mail', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'E-mail confirmado', exact: true })).toBeVisible();
  assert.equal((await page.request.get(`${base}/api/auth/session`)).status(), 401);
  step = 'entrar e conferir a jornada após o cadastro';
  await passwordLogin(page, base, identity.email);
  const session = await (await page.request.get(`${base}/api/auth/session`)).json();
  const fresh = await browser.newContext();
  try {
    for (const endpoint of ['request', 'preview', 'consume', 'register']) {
      const closed = await fresh.request.post(`${base}/api/auth/${endpoint}`, {
        headers: { 'x-matraca-request': '1' }, data: { email: identity.email },
      });
      assert.equal(closed.status(), 404);
    }
    assert.equal((await fresh.request.get(`${base}/api/auth/session`)).status(), 401);
  } finally { await fresh.close(); }
  assert.equal(session.user.email, identity.email); assert.deepEqual(session.user.roles, ['student']); assert.equal(session.org.id, orgId);
  const studentId = session.user.id as string;
  async function balance() { return (await (await page.request.get(`${base}/api/wallet`)).json()).wallet; }
  async function openAccountLink(name: string) {
    await page.getByRole('link', { name: 'Conta', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Minha conta', exact: true })).toBeVisible();
    await page.getByRole('link', { name, exact: true }).click();
  }
  assert.deepEqual(await balance(), { balance: 1, reserved: 0, available: 1 });
  await expect(page).toHaveURL(`${base}/app/today`);
  await openAccountLink('Minha jornada');
  await page.getByLabel('Profissão ou atividade', { exact: true }).fill('Analista de projetos');
  await page.getByLabel('Experiência em apresentações', { exact: true }).selectOption('beginner');
  await page.getByLabel('Objetivo 1', { exact: true }).fill('Apresentar uma ideia com clareza nas reuniões.');
  await page.getByRole('radio', { name: /Começar pela base/ }).check();
  await page.getByRole('button', { name: 'Salvar meu perfil', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Analista de projetos', exact: true })).toBeVisible();
  await openAccountLink('Loja');
  await page.locator('.shop-offer').filter({ has: page.getByRole('heading', { name: 'Comece sua jornada', exact: true }) }).getByRole('button', { name: 'Revisar pedido', exact: true }).click();
  const created = page.waitForResponse(response => response.url().endsWith('/api/commerce/orders') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Continuar para pagamento', exact: true }).click();
  const orderResponse = await created; assert.equal(orderResponse.status(), 201);
  const order = (await orderResponse.json()).order;
  assert.equal(order.amountCents, 12990); assert.equal(order.creditAmount, 7); assert.equal(order.courseVersionId, versionId);
  await expect(page.locator('.shop-order-detail')).toContainText('129,90');
  await expect(page.getByLabel('Resultado do pagamento simulado', { exact: true })).toHaveValue('default');
  await page.getByRole('button', { name: 'Simular pagamento', exact: true }).click();
  await expect(page.locator('.shop-notice')).toContainText('confirmado');
  assert.deepEqual(await balance(), { balance: 8, reserved: 0, available: 8 });
  await mkdir(resolve('.data'), { recursive: true });
  await page.screenshot({ path: resolve('.data/phase14-registration-checkout.png'), fullPage: true });
  await page.getByRole('link', { name: 'Ver minha jornada', exact: true }).click();
  await expect(page.getByRole('heading', { name: courseDocument.title, exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Continuar a jornada', exact: true }).click();
  await page.getByRole('button', { name: 'Uma ideia de cada vez', exact: true }).click();
  await expect(page.locator('.course-practice-brief')).toContainText('Estudar esta unidade não gera uma nova concessão.');
  await expect(page.locator('.course-study-credit-note')).toContainText('sem uma nova concessão');
  await expect(page.locator('.course-study-panel input[type="checkbox"]')).toHaveCount(2);
  for (const checkbox of await page.locator('.course-study-panel input[type="checkbox"]').all()) await checkbox.check();
  await page.getByRole('button', { name: 'Concluir esta unidade', exact: true }).click();
  await expect(page.getByText('Você concluiu este curso.', { exact: true })).toBeVisible();
  assert.deepEqual(await balance(), { balance: 8, reserved: 0, available: 8 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Você concluiu este curso.', { exact: true })).toBeVisible();
  await expect(page.locator('.course-study-panel input[type="checkbox"]').first()).toBeChecked();
  await page.screenshot({ path: resolve('.data/phase14-registration-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByText('Você concluiu este curso.', { exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: resolve('.data/phase14-registration-mobile.png'), fullPage: true });

  // A fresh login checks persistence and that welcome/acquisition grants do not repeat.
  step = 'encerrar a sessão e entrar novamente';
  await openAccountLink('Minha jornada');
  const signedOut = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/auth/logout');
  await page.getByRole('button', { name: 'Sair da conta', exact: true }).click();
  assert.equal((await signedOut).status(), 204);
  assert.equal((await page.request.get(base + '/api/auth/session')).status(), 401);
  await passwordLogin(page, base, identity.email);
  await openAccountLink('Minha jornada');
  await expect(page.getByRole('heading', { name: 'Analista de projetos', exact: true })).toBeVisible();
  await expect(page.locator('.journey-course-grid')).toContainText('1 de 1 unidades concluídas');
  assert.deepEqual(await balance(), { balance: 8, reserved: 0, available: 8 });
  await openAccountLink('Loja');
  await page.getByRole('button', { name: 'Meus pedidos', exact: true }).click();
  await expect(page.locator('.shop-order-row')).toHaveCount(1);
  await expect(page.locator('.shop-order-row')).toContainText('Comece sua jornada');
  await expect(page.locator('.shop-order-row')).toContainText('Confirmado');
  const enrollment = (await db.query('SELECT version_id,status FROM course_enrollments WHERE org_id=$1 AND student_id=$2', [orgId, studentId])).rows;
  assert.equal(enrollment.length, 1); assert.equal(enrollment[0].version_id, versionId);
  assert.equal((await db.query("SELECT count(*)::int AS total FROM wallet_entries WHERE org_id=$1 AND user_id=$2 AND source='purchase'", [orgId, studentId])).rows[0].total, 1);
  assert.equal((await db.query("SELECT count(*)::int AS total FROM users WHERE 'student'=ANY(roles)")).rows[0].total, 1);
  assert.deepEqual(pageErrors, []);
  await writeFile(resolve('.data/phase14-registration-results.json'), JSON.stringify({
    ok: true, journey: 'J01', recordedAt: new Date().toISOString(),
    head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    dirtyPaths: execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean),
    browser: 'Chromium', port, schema, sameContextSignupAndPurchase: true,
    studentCreatedThroughUi: true, codesConfirmed: 1, passwordLogins: 2, legacyLoginRoutesClosed: true, paidOrders: 1,
    courseVersion: 1, completedUnits: 1, initialCredits: 1, acquisitionCredits: 7,
    finalWallet: await balance(), pageErrors,
    screenshots: ['phase14-registration-checkout.png', 'phase14-registration-desktop.png', 'phase14-registration-mobile.png'],
  }, null, 2));
  process.stdout.write('F14 J01: visitante, cadastro por código, login com senha, compra na mesma sessão, perfil, matrícula v1, estudo sem concessão duplicada, recarga e novo login persistentes, saldo 8, mobile e zero pageerrors passaram.\n');
} catch (error) {
  let safeError = redactIdentitySecrets(error instanceof Error ? error.message : String(error));
  if (verificationCode) safeError = safeError.replaceAll(verificationCode, '[REDACTED]');
  const page = diagnosticPage;
  const route = page && !page.isClosed() ? new URL(page.url()).pathname : null;
  const form = route === '/register/client' && page ? await page.evaluate(() => {
    const email = document.querySelector<HTMLInputElement>('form.auth-form input[name="email"]');
    return {
      registeredForm: Boolean(document.querySelector('form.auth-form')),
      emailField: Boolean(email),
      expectedEmailLabel: Array.from(email?.labels ?? []).some(label => label.textContent?.trim() === 'Seu e-mail'),
    };
  }).catch(() => null) : null;
  const diagnostic = { step, route, bootstrap, pageErrorCount: pageErrors.length, form };
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(resolve('.data/phase14-registration-results.json'), JSON.stringify({ ok: false, journey: 'J01', recordedAt: new Date().toISOString(), error: safeError, diagnostic }, null, 2));
  process.stderr.write(`F14 J01 falhou: ${safeError}\nDiagnóstico de J01: ${JSON.stringify(diagnostic)}\n`);
  process.exitCode = 1;
} finally {
  if (originalPublicPort === undefined) delete process.env.APP_PUBLIC_PORT; else process.env.APP_PUBLIC_PORT = originalPublicPort;
  await browser?.close(); await app?.close(); await db.close();
  try { await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await control.close(); }
  await rm(temporary, { recursive: true, force: true });
}
