import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import { createPasswordFixture, testPassword } from '../tests/password-identity-fixture.js';
import { grantCredits } from '../server/wallet.js';
import { MockEvaluationProvider } from '../server/evaluation/provider.js';
import { startEvaluationWorker } from '../server/evaluation/worker.js';

// Isolated schema/storage and synthetic media; this exercises the real HTTP/UI flow with a mock evaluator.
const port = 3023, base = `http://av03-matraca.localhost:${port}`;
const previousPort = process.env.APP_PUBLIC_PORT;
const artifact = resolve('.data/av05-practice-routine-results.json');
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined, browser: Browser | undefined;
let stopWorker: (() => Promise<void>) | undefined, activePage: Page | undefined, step = 'preparação';
const pageErrors: string[] = [];
const redact = (value: string) => value.replaceAll(testPassword, '[REDACTED]').replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({ host: 'av03-matraca.localhost' });
  const { app, db, org } = fixture;
  const learner = await fixture.seedUser({ password: testPassword });
  await grantCredits(db, { orgId: org.orgId, userId: learner.userId, amount: 6, source: 'manual', sourceRef: 'av05-ui', eventKey: 'av05-ui-credits', reason: 'Créditos sintéticos para roteiro isolado' });
  await app.listen({ host: '127.0.0.1', port });
  stopWorker = startEvaluationWorker(db, new MockEvaluationProvider());
  browser = await chromium.launch({ channel: 'chromium', headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const observe = (page: Page) => { page.on('pageerror', error => pageErrors.push(redact(error.message))); return page; };
  const page = observe(await context.newPage()); activePage = page;
  async function action(target: Page, path: string, method: string, button: string, status: number) {
    activePage = target; step = `${method} ${path} → ${status}`;
    const waiting = target.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === method);
    await target.getByRole('button', { name: button, exact: true }).click();
    const response = await waiting; assert.equal(response.status(), status, step); return response;
  }
  async function login(target: Page, origin: string, email: string) {
    await target.goto(`${origin}/login`); await target.getByLabel('Seu e-mail', { exact: true }).fill(email); await target.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await action(target, '/api/auth/login', 'POST', 'Entrar', 200);
    await expect(target).toHaveURL(new RegExp(`${origin}/app/(today|journey)$`));
  }
  async function weekly() { const response = await page.request.get(`${base}/api/me/weekly-review`); assert.equal(response.status(), 200); return response.json(); }
  async function wallet() { return (await db.query('SELECT balance,reserved FROM wallets WHERE org_id=$1 AND user_id=$2', [org.orgId, learner.userId])).rows[0]; }
  async function tasks() { const response = await page.request.get(`${base}/api/me/practice-tasks?pageSize=50`); assert.equal(response.status(), 200); return (await response.json()).tasks as { id: string; title: string; revision: number }[]; }
  await login(page, base, learner.email);
  await page.getByRole('link', { name: 'Minha rotina', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Minha rotina', exact: true })).toBeVisible();
  await page.getByLabel('Práticas por semana', { exact: true }).fill('3'); await page.getByLabel('Minutos por prática', { exact: true }).fill('10');
  await action(page, '/api/me/routine', 'PUT', 'Salvar rotina', 200);
  await action(page, '/api/me/routine', 'PUT', 'Pausar rotina', 200);
  await page.reload(); await expect(page.getByRole('heading', { name: 'Sua rotina está pausada.', exact: true })).toBeVisible();
  let summary = await weekly(); assert.equal(summary.recordings.total, 0); assert.equal(summary.completedTasks.count, 0); assert.equal(summary.nextAction.kind, 'resume_routine');
  await action(page, '/api/me/routine', 'PUT', 'Retomar rotina', 200);
  await page.reload(); await expect(page.getByLabel('Práticas por semana', { exact: true })).toHaveValue('3');
  const createdGoal = await page.request.post(`${base}/api/me/goals`, { headers: { origin: base, 'x-matraca-request': '1' }, data: { clientKey: crypto.randomUUID(), objective: 'Explicar a proposta e combinar um próximo passo.', audience: 'Equipe sintética', situation: 'Reunião' } });
  assert.equal(createdGoal.status(), 201); const goal = (await createdGoal.json()).goal;
  await page.getByRole('link', { name: 'Nova tarefa', exact: true }).focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#task-editor-heading')).toBeFocused();
  await page.keyboard.press('Tab'); await expect(page.getByLabel('Título da tarefa', { exact: true })).toBeFocused();
  await page.getByLabel('Título da tarefa', { exact: true }).fill('Explicar uma ideia com começo e fim');
  await page.getByLabel('O que vou praticar', { exact: true }).fill('Fazer uma pausa antes de concluir.');
  await page.getByLabel('Objetivo vinculado', { exact: true }).selectOption(goal.id);
  await page.getByLabel('Prazo da tarefa', { exact: true }).fill('2027-02-10');
  const task = (await (await action(page, '/api/me/practice-tasks', 'POST', 'Salvar tarefa', 201)).json()).task;
  await expect(page.getByRole('heading', { name: task.title, exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Editar tarefa', exact: true }).click();
  await page.getByLabel('Andamento', { exact: true }).selectOption('completed');
  await page.getByLabel('Meu autorrelato', { exact: true }).fill('Percebi que preciso deixar uma pausa no final.');
  await action(page, `/api/me/practice-tasks/${task.id}`, 'PATCH', 'Salvar tarefa', 200);
  await expect(page.getByText('Concluída por você', { exact: true })).toBeVisible();
  summary = await weekly(); assert.equal(summary.completedTasks.count, 1); assert.equal(summary.recordings.total, 0); assert.ok(summary.evaluations.every((item: { completed: number }) => item.completed === 0));
  await page.getByRole('button', { name: 'Ver histórico', exact: true }).click(); await expect(page.getByText(/Revisão 2 · Concluída por você/)).toBeVisible();

  step = 'edição concorrente preserva campos e histórico';
  await page.getByRole('link', { name: 'Editar tarefa', exact: true }).click();
  const other = observe(await context.newPage()); await other.goto(`${base}/app/routine?taskId=${task.id}`);
  await other.getByLabel('Prazo da tarefa', { exact: true }).fill('2027-02-12'); await other.getByLabel('Andamento', { exact: true }).selectOption('planned');
  await action(other, `/api/me/practice-tasks/${task.id}`, 'PATCH', 'Salvar tarefa', 200);
  await page.getByLabel('O que vou praticar', { exact: true }).fill('Meu rascunho continua aqui.');
  await action(page, `/api/me/practice-tasks/${task.id}`, 'PATCH', 'Salvar tarefa', 409);
  await expect(page.getByLabel('O que vou praticar', { exact: true })).toHaveValue('Meu rascunho continua aqui.'); await expect(page.getByRole('alert')).toBeFocused();
  await page.getByRole('button', { name: 'Recarregar e descartar esta edição', exact: true }).click();
  await expect(page.getByLabel('Prazo da tarefa', { exact: true })).toHaveValue('2027-02-12'); await expect(page.getByLabel('Andamento', { exact: true })).toHaveValue('planned');
  await other.close(); assert.equal((await weekly()).completedTasks.count, 1);

  step = 'modelo explícito sem sobrescrever objetivo';
  await page.goto(`${base}/app/practice-models`);
  await expect(page.locator('.practice-template-grid article')).toHaveCount(10);
  const model = page.locator('.practice-template-grid article').filter({ has: page.getByRole('heading', { name: 'Reunião', exact: true }) });
  await model.getByRole('link', { name: 'Criar tarefa com este modelo', exact: true }).click();
  await expect(page.getByLabel('Título da tarefa', { exact: true })).toHaveValue('Reunião');
  await expect(page.getByLabel('O que vou praticar', { exact: true })).not.toHaveValue('');
  const modeled = (await (await action(page, '/api/me/practice-tasks', 'POST', 'Salvar tarefa', 201)).json()).task;
  assert.equal(modeled.templateKey, 'meeting'); assert.equal(modeled.templateVersion, 1);
  const unchangedGoal = await page.request.get(`${base}/api/me/goals/${goal.id}`); assert.equal((await unchangedGoal.json()).goal.revision, goal.revision);
  await page.goto(`${base}/app/practice-models`); await model.getByRole('link', { name: 'Praticar este modelo', exact: true }).click();
  await expect(page).toHaveURL(`${base}/app/recordings?templateKey=meeting&templateVersion=1`);
  await expect(page.getByLabel('Objetivo', { exact: true })).toHaveValue('Explicar um ponto e propor um próximo passo em uma reunião.');
  assert.equal((await db.query('SELECT count(*)::int AS total FROM recordings WHERE student_id=$1', [learner.userId])).rows[0].total, 0);

  step = 'tarefa com objetivo em rascunho usa o título sugerido';
  const draftGoalResponse = await page.request.post(`${base}/api/me/goals`, { headers: { origin: base, 'x-matraca-request': '1' }, data: { clientKey: crypto.randomUUID(), objective: null, situation: 'Ainda estou preparando o contexto' } });
  assert.equal(draftGoalResponse.status(), 201); const draftGoal = (await draftGoalResponse.json()).goal;
  await page.goto(`${base}/app/routine?new=1`);
  await page.getByLabel('Título da tarefa', { exact: true }).fill('Organizar o começo da minha fala');
  await page.getByLabel('Objetivo vinculado', { exact: true }).selectOption(draftGoal.id);
  const draftTask = (await (await action(page, '/api/me/practice-tasks', 'POST', 'Salvar tarefa', 201)).json()).task;
  await expect(page.locator('.practice-task-list article')).toHaveCount(3);
  const draftCard = page.locator('.practice-task-list article').filter({ has: page.getByRole('heading', { name: draftTask.title, exact: true }) });
  await expect(draftCard.getByRole('link', { name: 'Praticar esta tarefa', exact: true })).toHaveAttribute('href', `/app/recordings?practiceTaskId=${draftTask.id}`);
  await draftCard.getByRole('link', { name: 'Praticar esta tarefa', exact: true }).click();
  await expect(page).toHaveURL(`${base}/app/recordings?practiceTaskId=${draftTask.id}`);
  await expect(page.getByLabel('Objetivo', { exact: true })).toHaveValue(draftTask.title);
  await expect(page.getByText(`Tarefa: ${draftTask.title}`, { exact: true })).toBeVisible();

  step = 'gravação real e avaliação simulada vinculadas';
  const media = join(fixture.root, 'av05-fala.wav');
  await promisify(execFile)(ffmpeg.path, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=2', '-c:a', 'pcm_s16le', media]);
  async function upload() { await page.getByLabel('Selecionar gravação', { exact: true }).setInputFiles(media); const response = await action(page, '/api/recordings', 'POST', 'Salvar gravação', 201); return (await response.json()).recording as { id: string }; }
  async function evaluate(scenario: 'success' | 'permanent' = 'success') { await page.getByLabel('Cenário do simulador').selectOption(scenario); const response = await action(page, '/api/evaluations', 'POST', 'Solicitar avaliação', 202); const evaluation = (await response.json()).evaluation; await expect(page).toHaveURL(`${base}/app/evaluations/${evaluation.id}`); if (scenario === 'success') await expect(page.getByRole('heading', { name: 'Relatório simulado', exact: true })).toBeVisible(); else await expect(page.locator('.evaluation-status-failed')).toBeVisible(); return evaluation.id as string; }
  await page.goto(`${base}/app/routine`);
  const originalTask = page.locator('.practice-task-list article').filter({ has: page.getByRole('heading', { name: task.title, exact: true }) });
  await originalTask.getByRole('link', { name: 'Praticar esta tarefa', exact: true }).click();
  await expect(page.getByLabel('Objetivo', { exact: true })).toHaveValue(goal.objective);
  const startingBalance = (await wallet()).balance;
  const firstRecording = await upload(); assert.deepEqual(await wallet(), { balance: startingBalance, reserved: 0 });
  const firstEvaluation = await evaluate(); assert.deepEqual(await wallet(), { balance: startingBalance - 1, reserved: 0 });
  const xpBefore = (await db.query('SELECT count(*)::int AS count FROM xp_events WHERE student_id=$1', [learner.userId])).rows[0].count;
  await page.getByRole('link', { name: 'Definir meu próximo foco', exact: true }).click();
  await expect(page.getByLabel('Título da tarefa', { exact: true })).toHaveValue(''); await expect(page.getByLabel('O que vou praticar', { exact: true })).toHaveValue('');
  await page.getByLabel('Título da tarefa', { exact: true }).fill('Escolher uma pausa consciente'); await page.getByLabel('O que vou praticar', { exact: true }).fill('Quero observar a pausa que eu mesmo escolhi.');
  const focus = (await (await action(page, '/api/me/practice-tasks', 'POST', 'Salvar tarefa', 201)).json()).task;
  assert.equal(focus.sourceRecordingId, firstRecording.id); assert.equal(focus.sourceEvaluationId, firstEvaluation); assert.equal(focus.source, 'self'); assert.equal(focus.goalId, goal.id);
  await page.goto(`${base}/app/evaluations/${firstEvaluation}`); await page.getByRole('link', { name: 'Gravar nova tentativa', exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('previousRecordingId')).toBe(firstRecording.id);
  await expect(page.getByLabel('Objetivo', { exact: true })).toHaveValue(goal.objective);
  const secondRecording = await upload(); const secondEvaluation = await evaluate();
  const linkage = (await db.query('SELECT goal_id,previous_recording_id,practice_task_id FROM recordings WHERE id=$1', [secondRecording.id])).rows[0];
  assert.equal(linkage.goal_id, goal.id); assert.equal(linkage.previous_recording_id, firstRecording.id);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM xp_events WHERE student_id=$1', [learner.userId])).rows[0].count, xpBefore);
  assert.deepEqual(await wallet(), { balance: startingBalance - 2, reserved: 0 });

  step = 'falha preserva gravação e libera reserva';
  await page.goto(`${base}/app/recordings`); await page.getByRole('button', { name: new RegExp(goal.objective.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click();
  const failedEvaluation = await evaluate('permanent'); assert.deepEqual(await wallet(), { balance: startingBalance - 2, reserved: 0 });
  assert.equal((await db.query('SELECT count(*)::int AS total FROM recordings WHERE student_id=$1', [learner.userId])).rows[0].total, 2);
  await page.goto(`${base}/app/evolution`); await expect(page.getByRole('heading', { name: 'Minha evolução', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Duas tentativas, critério por critério.', exact: true })).toBeVisible();
  await expect(page.getByTestId(`attempt-${failedEvaluation}`)).toContainText('Avaliação não concluída');
  await expect(page.getByTestId(`attempt-${firstEvaluation}`)).toContainText('Relatório disponível');
  await expect(page.getByTestId(`attempt-${secondEvaluation}`)).toContainText('Relatório disponível');
  await expect(page.getByText('Sem evidência', { exact: true }).first()).toBeVisible();

  step = 'retenção mantém histórico sem notas e revisão distingue registros';
  await db.query("UPDATE evaluation_results SET report='{}'::jsonb,report_removed_at=clock_timestamp() WHERE request_id=$1", [firstEvaluation]);
  await page.reload(); const removed = page.getByTestId(`attempt-${firstEvaluation}`);
  await expect(removed).toContainText('Relatório removido conforme a retenção'); await expect(removed.getByRole('link', { name: 'Abrir relatório', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Duas tentativas, critério por critério.', exact: true })).toHaveCount(0);
  await expect(removed.getByRole('link', { name: 'Fazer nova tentativa', exact: true })).toBeVisible();
  await page.goto(`${base}/app/weekly-review`);
  await expect(page.getByText(/Fuso: America\/Sao_Paulo/)).toBeVisible(); await expect(page.getByTestId('weekly-recordings')).toHaveText('2'); await expect(page.getByTestId('weekly-tasks')).toHaveText('1');
  summary = await weekly(); assert.equal(summary.evaluations.find((item: { provider: string }) => item.provider === 'mock').completed, 2); assert.equal(summary.nextAction.kind, 'practice_task');
  await page.setViewportSize({ width: 390, height: 844 }); await expect(page.getByRole('heading', { name: 'Revisão da semana', exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await mkdir(resolve('.data'), { recursive: true }); await page.screenshot({ path: resolve('.data/av05-weekly-mobile.png'), fullPage: true });
  await page.goto(`${base}/app/routine`); await expect(page.locator('.practice-task-list article')).toHaveCount(4); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); await page.screenshot({ path: resolve('.data/av05-routine-mobile.png'), fullPage: true });
  await page.route('**/api/me/weekly-review', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Indisponível"}' }));
  await page.goto(`${base}/app/weekly-review`); await expect(page.getByRole('alert')).toBeVisible(); await expect(page.getByTestId('weekly-recordings')).toHaveCount(0); await page.unroute('**/api/me/weekly-review');

  step = 'parceiro mantém evolução e navegação escolar';
  const partner = await fixture.tenant('partner', 'av03-partner.localhost'); const pupil = await fixture.seedUser({ org: partner, password: testPassword });
  const partnerContext = await browser.newContext(), partnerPage = observe(await partnerContext.newPage()), partnerBase = `http://${partner.host}:${port}`;
  await login(partnerPage, partnerBase, pupil.email); await partnerPage.goto(`${partnerBase}/app/evolution`);
  await expect(partnerPage.getByRole('heading', { name: 'Veja o que muda a cada tentativa.', exact: true })).toBeVisible(); await expect(partnerPage.getByRole('link', { name: 'Minhas turmas', exact: true })).toBeVisible();
  assert.equal((await partnerPage.request.get(`${partnerBase}/api/me/routine`)).status(), 403);
  await partnerPage.goto(`${partnerBase}/app/routine`); await expect(partnerPage).toHaveURL(`${partnerBase}/app/journey`);
  await partnerContext.close(); assert.deepEqual(pageErrors, []); assert.equal((await tasks()).length, 4);
  await writeFile(artifact, JSON.stringify({ ok: true, phase: 'AV05', head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), recordedAt: new Date().toISOString(), syntheticOnly: true, browser: 'Chromium', routineResume: true, tasksSelfReported: true, concurrentEditPreserved: true, templateExplicit: true, draftGoalTaskFallback: true, realMediaAttempts: 2, failedEvaluationReleased: true, goalAndPreviousLinked: true, comparableDistinctRecordings: true, removedReportHistory: true, weeklySeparated: true, partnerPreserved: true, keyboard: true, pageErrors, screenshots: ['av05-weekly-mobile.png', 'av05-routine-mobile.png'] }, null, 2));
  process.stdout.write('AV05: rotina, tarefas próprias, modelos, repetição, falha, evolução, retenção, revisão semanal e parceiro passaram.\n');
  await context.close();
} catch (cause) {
  const alerts = await activePage?.getByRole('alert').allTextContents().catch(() => []);
  const error = redact(`${step}: ${cause instanceof Error ? cause.message : String(cause)}; alerta=${alerts}; pageerrors=${pageErrors.join(',')}`);
  await mkdir(resolve('.data'), { recursive: true }); await writeFile(artifact, JSON.stringify({ ok: false, phase: 'AV05', recordedAt: new Date().toISOString(), error }, null, 2));
  process.stderr.write(`AV05: ${error}\n`); process.exitCode = 1;
} finally {
  await stopWorker?.(); await browser?.close(); await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT; else process.env.APP_PUBLIC_PORT = previousPort;
}
