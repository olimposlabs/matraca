import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import { createPasswordFixture, testPassword, type PasswordMail } from '../tests/password-identity-fixture.js';
import { journeyIntents } from '../client/journey-intent.js';
import { MockEvaluationProvider } from '../server/evaluation/provider.js';
import { startEvaluationWorker } from '../server/evaluation/worker.js';
import { confirmPilotRegistration } from './password-ui-fixture.js';

// Synthetic identities, disposable database/storage, real browser and mock evaluation.
const port = 3022, base = `http://av03-matraca.localhost:${port}`;
const oldPort = process.env.APP_PUBLIC_PORT;
const artifact = resolve('.data/av04-avulso-journey-results.json');
const secrets = new Set([testPassword]);
const pageErrors: string[] = [];
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined, browser: Browser | undefined;
let stopWorker: (() => Promise<void>) | undefined, step = 'preparação';
let activePage: Page | undefined;
const redact = (value: string) => [...secrets].reduce((text, secret) => text.replaceAll(secret, '[REDACTED]'), value).replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]').replace(/\b\d{8}\b/gu, '[REDACTED]');
try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({ host: 'av03-matraca.localhost' });
  const { app, db, org } = fixture;
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({ channel: 'chromium', headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
  await mkdir(resolve('.data'), { recursive: true });
  const observe = (page: Page) => { page.on('pageerror', cause => pageErrors.push(redact(cause.message))); return page; };
  async function action(page: Page, path: string, method: string, button: string, status: number) {
    activePage = page;
    step = `${method} ${path} → ${status}`;
    const waiting = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === method);
    await page.getByRole('button', { name: button, exact: true }).click();
    const response = await waiting; assert.equal(response.status(), status, step); return response;
  }
  async function state(page: Page) {
    const response = await page.request.get(`${base}/api/me/onboarding`); assert.equal(response.status(), 200); return response.json();
  }
  async function passwordLogin(page: Page, target: string, email: string) {
    await page.getByLabel('Seu e-mail', { exact: true }).fill(email);
    await page.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await action(page, '/api/auth/login', 'POST', 'Entrar', 200);
    assert.equal(new URL(page.url()).origin, target);
  }
  const contexts = [];
  let mainPage: Page | undefined, mainUserId = '', mainGoalId = '';
  const addresses = Object.keys(journeyIntents).map((_, index) => `avulso-${index}@example.test`);
  for (const [index, [intent, choice]] of Object.entries(journeyIntents).entries()) {
    step = `entrada ${intent}`;
    const context = await browser.newContext({ viewport: { width: index === 0 ? 390 : 1440, height: index === 0 ? 844 : 1000 }, reducedMotion: 'reduce' });
    contexts.push(context);
    const page = observe(await context.newPage());
    await page.goto(base);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Pratique a fala');
    if (index === 0) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: resolve('.data/av04-landing-mobile.png'), fullPage: true });
    }
    await page.locator('.entry-intent-card').filter({ has: page.getByRole('heading', { name: choice.title, exact: true }) }).click();
    await expect(page).toHaveURL(`${base}/register/client?intent=${intent}`);
    await page.getByLabel('Como podemos chamar você?', { exact: true }).fill('Cliente sintético');
    await page.getByLabel('Seu e-mail', { exact: true }).fill(addresses[index]);
    await page.getByLabel('Crie sua senha', { exact: true }).fill(testPassword);
    await confirmPilotRegistration(page);
    const created = await action(page, '/api/auth/register/client', 'POST', 'Criar conta de cliente', 202);
    const challengeId = (await created.json()).challengeId;
    await expect(page).toHaveURL(`${base}/verify-email?challengeId=${challengeId}&intent=${intent}`);
    await page.reload();
    const mail: PasswordMail = (await fixture.mail(org.orgId)).find(item => item.id === challengeId)!;
    assert.ok(mail?.code); secrets.add(mail.code!);
    await page.getByLabel('Código de confirmação', { exact: true }).fill(mail.code!);
    await action(page, '/api/auth/verify-email', 'POST', 'Confirmar e-mail', 204);
    await page.getByRole('link', { name: 'Entrar na minha conta', exact: true }).click();
    await expect(page).toHaveURL(`${base}/login?intent=${intent}`);
    await passwordLogin(page, base, addresses[index]);
    await expect(page.getByRole('heading', { name: 'Prepare seu próximo passo.', exact: true })).toBeVisible();
    await expect(page.getByRole('radio', { name: new RegExp(choice.title) })).toBeChecked();
    await action(page, '/api/me/onboarding', 'PUT', 'Salvar e continuar', 200);
    await expect(page.getByLabel('Objetivo da fala', { exact: true })).toBeVisible();
    await expect(page.locator('#onboarding-step-title')).toBeFocused();
    await expect(page.getByLabel('Profissão ou atividade', { exact: true })).toHaveCount(0);
    if (index === 0) {
      await page.getByLabel('Situação', { exact: true }).fill('Reunião do projeto');
      await action(page, '/api/me/goals', 'POST', 'Salvar e sair', 201);
      await expect(page.getByRole('heading', { name: 'Hoje', exact: true })).toBeVisible();
      await page.reload();
      await page.getByRole('link', { name: 'Continuar meu objetivo', exact: true }).click();
      await expect(page.getByLabel('Situação', { exact: true })).toHaveValue('Reunião do projeto');
      const draft = await state(page); mainGoalId = draft.goal.id;
      assert.equal(draft.goal.objective, null); assert.equal(draft.onboarding.stage, 'in_progress');
    }
    await page.getByLabel('Objetivo da fala', { exact: true }).fill(`Apresentar a proposta ${index + 1} com clareza.`);
    await page.getByLabel('Público', { exact: true }).fill('Equipe do projeto');
    await page.getByLabel('Mensagem principal', { exact: true }).fill('A proposta resolve uma necessidade concreta.');
    await page.getByLabel('Resultado desejado', { exact: true }).fill('Combinar o próximo passo.');
    await page.getByLabel('Data prevista', { exact: true }).fill('2027-02-10');
    await action(page, index === 0 ? `/api/me/goals/${mainGoalId}` : '/api/me/goals', index === 0 ? 'PATCH' : 'POST', 'Salvar e continuar', index === 0 ? 200 : 201);
    await expect(page.getByLabel('Experiência', { exact: true })).toBeVisible();
    await expect(page.locator('#onboarding-step-title')).toBeFocused();
    if (index === 0) {
      await page.getByRole('button', { name: 'Voltar', exact: true }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByLabel('Objetivo da fala', { exact: true })).toBeVisible();
      await expect(page.locator('#onboarding-step-title')).toBeFocused();
      await page.getByRole('button', { name: /Seu jeito de praticar/ }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByLabel('Experiência', { exact: true })).toBeVisible();
      await expect(page.locator('#onboarding-step-title')).toBeFocused();
    }
    await page.getByLabel('Tempo para praticar', { exact: true }).fill('10');
    await page.getByLabel('Formato de prática', { exact: true }).selectOption('audio');
    await action(page, '/api/me/onboarding', 'PUT', 'Concluir preparação', 200);
    await expect(page.getByRole('heading', { name: 'Hoje', exact: true })).toBeVisible();
    const current = await state(page);
    assert.equal(current.onboarding.intent, intent); assert.equal(current.onboarding.stage, 'completed');
    assert.equal(current.onboarding.availableMinutes, 10); assert.equal(current.goal.targetDate, '2027-02-10');
    assert.equal((await db.query('SELECT profile FROM users WHERE org_id=$1 AND email=$2', [org.orgId, addresses[index]])).rows[0].profile.profession, undefined);
    if (intent === 'build_habit') await expect(page.getByRole('heading', { name: 'Uma prática de cada vez.', exact: true })).toBeVisible();
    if (intent === 'find_mentor') {
      await expect(page.getByRole('link', { name: 'Conhecer os serviços dos mentores' })).toHaveAttribute('href', '/offers');
      await expect(page.getByRole('link', { name: 'Publicar meu pedido de ajuda' })).toHaveAttribute('href', '/app/requests/new');
    }
    if (index === 0) {
      mainPage = page;
      mainUserId = (await (await page.request.get(`${base}/api/auth/session`)).json()).user.id;
      await page.screenshot({ path: resolve('.data/av04-today-mobile.png'), fullPage: true });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
  }
  const page = mainPage!;
  step = 'edição concorrente';
  await page.goto(`${base}/app/onboarding?step=goal`);
  await expect(page.getByLabel('Objetivo da fala', { exact: true })).toHaveValue('Apresentar a proposta 1 com clareza.');
  const other = observe(await page.context().newPage());
  await other.goto(`${base}/app/onboarding?step=goal`);
  await expect(other.getByLabel('Objetivo da fala', { exact: true })).toHaveValue('Apresentar a proposta 1 com clareza.');
  await other.getByLabel('Objetivo da fala', { exact: true }).fill('Proposta atualizada em outra aba.');
  await action(other, `/api/me/goals/${mainGoalId}`, 'PATCH', 'Salvar e sair', 200);
  await page.getByLabel('Objetivo da fala', { exact: true }).fill('Rascunho ainda nesta aba.');
  await action(page, `/api/me/goals/${mainGoalId}`, 'PATCH', 'Salvar e sair', 409);
  await expect(page.getByRole('alert')).toContainText('Seus campos foram mantidos');
  await expect(page.getByRole('alert')).toBeFocused();
  await expect(page.getByLabel('Objetivo da fala', { exact: true })).toHaveValue('Rascunho ainda nesta aba.');
  await page.getByRole('button', { name: 'Recarregar e descartar esta edição', exact: true }).click();
  await expect(page.getByLabel('Objetivo da fala', { exact: true })).toHaveValue('Proposta atualizada em outra aba.');
  await other.close();

  // A successful goal update must not adopt a newer onboarding revision while
  // retaining stale preferences in memory.
  step = 'preferências concorrentes após edição do objetivo';
  const preferences = observe(await page.context().newPage());
  await preferences.goto(`${base}/app/onboarding?step=preferences`);
  await expect(preferences.getByLabel('Tempo para praticar', { exact: true })).toHaveValue('10');
  await preferences.getByLabel('Tempo para praticar', { exact: true }).fill('30');
  await action(preferences, '/api/me/onboarding', 'PUT', 'Salvar e sair', 200);
  await page.getByLabel('Objetivo da fala', { exact: true }).fill('Proposta atualizada em outra aba.');
  await action(page, `/api/me/goals/${mainGoalId}`, 'PATCH', 'Salvar e continuar', 200);
  await expect(page.getByLabel('Tempo para praticar', { exact: true })).toHaveValue('10');
  await action(page, '/api/me/onboarding', 'PUT', 'Concluir preparação', 409);
  await expect(page.getByLabel('Tempo para praticar', { exact: true })).toHaveValue('10');
  assert.equal((await state(page)).onboarding.availableMinutes, 30);
  await page.getByRole('button', { name: 'Recarregar e descartar esta edição', exact: true }).click();
  await expect(page.getByLabel('Tempo para praticar', { exact: true })).toHaveValue('30');
  await preferences.close();

  step = 'prática vinculada, sem curso, crédito e retenção';
  await db.query("UPDATE orgs SET settings=settings||'{\"coursesEnabled\":false}'::jsonb WHERE id=$1", [org.orgId]);
  await db.query('UPDATE wallets SET balance=1,reserved=1 WHERE user_id=$1', [mainUserId]);
  await page.goto(`${base}/app/today`);
  await expect(page.getByTestId('today-available')).toHaveText('0');
  await expect(page.getByText('1 crédito reservado em avaliações.', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Seu espaço de prática está aberto.', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Praticar sem avaliação', exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('goalId')).toBe(mainGoalId);
  await expect(page.getByLabel('Objetivo', { exact: true })).toHaveValue('Proposta atualizada em outra aba.');
  const audio = join(fixture.root, 'fala-sintetica.wav');
  await promisify(execFile)(ffmpeg.path, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=2', '-c:a', 'pcm_s16le', audio]);
  await page.getByLabel('Selecionar gravação', { exact: true }).setInputFiles(audio);
  const uploadWait = page.waitForResponse(response => new URL(response.url()).pathname === '/api/recordings' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Salvar gravação', exact: true }).click();
  const uploaded = await uploadWait; assert.equal(uploaded.status(), 201);
  const recording = (await uploaded.json()).recording;
  const stored = (await db.query('SELECT goal_id,goal_revision,objective FROM recordings WHERE id=$1', [recording.id])).rows[0];
  assert.equal(stored.goal_id, mainGoalId); assert.equal(stored.goal_revision, (await state(page)).goal.revision);
  assert.equal(stored.objective, 'Proposta atualizada em outra aba.');
  assert.equal((await db.query('SELECT count(*)::int AS total FROM evaluation_requests WHERE recording_id=$1', [recording.id])).rows[0].total, 0);
  assert.deepEqual((await db.query('SELECT balance,reserved FROM wallets WHERE user_id=$1', [mainUserId])).rows[0], { balance: 1, reserved: 1 });
  await db.query('UPDATE wallets SET reserved=0 WHERE user_id=$1', [mainUserId]);
  stopWorker = startEvaluationWorker(db, new MockEvaluationProvider());
  await page.reload();
  await page.getByRole('button', { name: /Proposta atualizada em outra aba/ }).click();
  await page.getByRole('button', { name: 'Solicitar avaliação', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Relatório simulado', exact: true })).toBeVisible();
  await stopWorker(); stopWorker = undefined;
  await db.query("UPDATE evaluation_results SET report='{}'::jsonb,report_removed_at=clock_timestamp() WHERE student_id=$1", [mainUserId]);
  await page.goto(`${base}/app/today`);
  await expect(page.getByRole('heading', { name: 'O relatório anterior não está mais disponível.', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Abrir relatório', exact: true })).toHaveCount(0);
  await expect(page.getByTestId('today-available')).toHaveText('0');

  step = 'falha de leitura não vira saldo zero';
  await page.route('**/api/me/today', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Indisponível"}' }));
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('Não foi possível consultar');
  await expect(page.getByTestId('today-available')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Praticar', exact: true }).last()).toHaveAttribute('href', '/app/recordings');
  await page.unroute('**/api/me/today');

  step = 'guarda preserva somente intenção permitida';
  const fresh = await browser.newContext(), returning = observe(await fresh.newPage());
  await returning.goto(`${base}/app/onboarding?intent=build_habit&returnTo=https://example.test`);
  await expect(returning).toHaveURL(`${base}/login?intent=build_habit`);
  await passwordLogin(returning, base, addresses[0]);
  await expect(returning.getByRole('radio', { name: /Criar uma rotina de prática/ })).toBeChecked();
  assert.equal((await state(returning)).onboarding.intent, 'prepare_speech', 'Abrir outra intenção não sobrescreve a escolha salva.');
  await returning.getByRole('link', { name: 'Ir para Hoje', exact: true }).click();
  await expect(returning).toHaveURL(`${base}/app/today`);
  await fresh.close();
  const invalid = await browser.newContext(), invalidPage = observe(await invalid.newPage());
  await invalidPage.goto(`${base}/app/onboarding?intent=__proto__&returnTo=https://example.test`);
  await expect(invalidPage).toHaveURL(`${base}/login`);
  await invalid.close();

  step = 'pular preparação, parceiro e teclado';
  const empty = await fixture.seedUser({ email: 'sem-preparacao@example.test', password: testPassword });
  const emptyContext = await browser.newContext(), emptyPage = observe(await emptyContext.newPage());
  await emptyPage.goto(`${base}/login`); await passwordLogin(emptyPage, base, empty.email);
  await expect(emptyPage).toHaveURL(`${base}/app/today`);
  await expect(emptyPage.getByRole('link', { name: 'Preparar meu objetivo', exact: true })).toBeVisible();
  const practice = emptyPage.getByRole('link', { name: 'Praticar', exact: true }).last();
  await practice.focus(); await emptyPage.keyboard.press('Enter');
  await expect(emptyPage).toHaveURL(`${base}/app/recordings`);
  await expect(emptyPage.getByLabel('Objetivo', { exact: true })).toHaveValue('');
  await emptyContext.close();
  const partner = await fixture.tenant('partner', 'av03-partner.localhost');
  const pupil = await fixture.seedUser({ org: partner, password: testPassword });
  const partnerBase = `http://${partner.host}:${port}`, partnerContext = await browser.newContext(), partnerPage = observe(await partnerContext.newPage());
  await partnerPage.goto(`${partnerBase}/app/onboarding?intent=find_mentor`);
  await expect(partnerPage).toHaveURL(`${partnerBase}/login`);
  await passwordLogin(partnerPage, partnerBase, pupil.email);
  await expect(partnerPage).toHaveURL(`${partnerBase}/app/journey`);
  await expect(partnerPage.getByLabel('Profissão ou atividade', { exact: true })).toBeVisible();
  await expect(partnerPage.getByRole('link', { name: 'Minhas turmas', exact: true })).toBeVisible();
  await expect(partnerPage.getByRole('link', { name: 'Hoje', exact: true })).toHaveCount(0);
  assert.equal((await partnerPage.request.get(`${partnerBase}/api/me/today`)).status(), 403);
  await partnerContext.close();
  await page.goto(`${base}/account`);
  await expect(page.getByRole('link', { name: 'Minha jornada', exact: true })).toHaveAttribute('href', '/app/journey');
  await expect(page.getByRole('link', { name: 'Minha carteira', exact: true })).toBeVisible();
  assert.deepEqual(pageErrors, []);
  await writeFile(artifact, JSON.stringify({ ok: true, phase: 'AV04', recordedAt: new Date().toISOString(), head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), syntheticOnly: true, browser: 'Chromium', intents: Object.keys(journeyIntents), partialResume: true, concurrentEditPreserved: true, recordingLinked: true, practiceWithoutCredits: true, coursesDisabled: true, removedReport: true, partnerPreserved: true, keyboard: true, pageErrors, screenshots: ['av04-landing-mobile.png', 'av04-today-mobile.png'] }, null, 2));
  process.stdout.write('AV04: três entradas, preparação parcial, revisão concorrente, Hoje, prática vinculada sem saldo/curso, retenção e parceiro passaram.\n');
  for (const context of contexts) await context.close();
} catch (cause) {
  const visibleError = await activePage?.getByRole('alert').allTextContents().catch(() => []);
  const visibleStep = await activePage?.locator('#onboarding-step-title').allTextContents().catch(() => []);
  const error = redact(`${step}: ${cause instanceof Error ? cause.message : String(cause)}; etapa=${visibleStep}; alerta=${visibleError}; pageerrors=${pageErrors.join(',')}`);
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(artifact, JSON.stringify({ ok: false, phase: 'AV04', recordedAt: new Date().toISOString(), error }, null, 2));
  process.stderr.write(`AV04: ${error}\n`); process.exitCode = 1;
} finally {
  await stopWorker?.(); await browser?.close(); await fixture?.close();
  if (oldPort === undefined) delete process.env.APP_PUBLIC_PORT; else process.env.APP_PUBLIC_PORT = oldPort;
}
