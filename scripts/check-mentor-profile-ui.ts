import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import sharp from 'sharp';
import type { MentorProfileView } from '../server/mentor-profiles.js';
import {
  createPasswordFixture,
  testPassword,
  type PasswordMail,
} from '../tests/password-identity-fixture.js';
import { confirmPilotRegistration } from './password-ui-fixture.js';

const port = 3024,
  base = `http://av03-matraca.localhost:${port}`;
const previousPort = process.env.APP_PUBLIC_PORT,
  artifact = resolve('.data/av06-mentor-profile-results.json');
const own = '/api/marketplace/me/mentor-profile',
  assets = '/api/marketplace/me/mentor-assets';
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined,
  browser: Browser | undefined,
  activePage: Page | undefined;
let step = 'preparação';
const pageErrors: string[] = [],
  secrets = new Set([testPassword]);
const redact = (value: string) =>
  [...secrets]
    .reduce((text, secret) => text.replaceAll(secret, '[REDACTED]'), value)
    .replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({ host: 'av03-matraca.localhost' });
  const { app, db, org } = fixture;
  const central = await fixture.tenant('backoffice', 'av03-backoffice.localhost');
  const operator = await fixture.seedUser({ org: central, roles: ['operator'], password: testPassword });
  const centralBase = `http://${central.host}:${port}`;
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'],
  });
  const observe = (page: Page) => {
    page.on('pageerror', (cause) => pageErrors.push(redact(cause.message)));
    return page;
  };
  const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: 'reduce',
    }),
    page = observe(await context.newPage());
  activePage = page;
  async function action(target: Page, path: string, method: string, button: string, status = 200) {
    activePage = target;
    step = `${method} ${path} → ${status}`;
    const waiting = target.waitForResponse(
      (response) => new URL(response.url()).pathname === path && response.request().method() === method,
    );
    await target.getByRole('button', { name: button, exact: true }).click();
    const response = await waiting;
    assert.equal(response.status(), status, step);
    return response;
  }
  async function login(target: Page, origin: string, email: string, destination: string) {
    await target.goto(`${origin}/login`);
    await target.getByLabel('Seu e-mail', { exact: true }).fill(email);
    await target.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await action(target, '/api/auth/login', 'POST', 'Entrar');
    await expect(target).toHaveURL(`${origin}${destination}`);
  }
  async function profile(): Promise<MentorProfileView> {
    const response = await page.request.get(`${base}${own}`);
    assert.equal(response.status(), 200);
    return response.json();
  }
  async function session(target: Page, origin = base) {
    const response = await target.request.get(`${origin}/api/auth/session`);
    assert.equal(response.status(), 200);
    return response.json();
  }
  step = 'cadastro e verificação de mentor';
  await page.goto(`${base}/register/mentor`);
  await page.getByLabel('Como podemos chamar você?', { exact: true }).fill('Conta sintética privada');
  await page.getByLabel('Seu e-mail', { exact: true }).fill('mentor-av06@example.test');
  await page.getByLabel('Crie sua senha', { exact: true }).fill(testPassword);
  await confirmPilotRegistration(page);
  const challenge = (
    await (await action(page, '/api/auth/register/mentor', 'POST', 'Criar conta de mentor', 202)).json()
  ).challengeId;
  await expect(page).toHaveURL(`${base}/verify-email?challengeId=${challenge}&profile=mentor`);
  const mail: PasswordMail = (await fixture.mail(org.orgId)).find((item) => item.id === challenge)!;
  assert.ok(mail.code);
  secrets.add(mail.code!);
  await page.getByLabel('Código de confirmação', { exact: true }).fill(mail.code!);
  await action(page, '/api/auth/verify-email', 'POST', 'Confirmar e-mail', 204);
  await login(page, base, 'mentor-av06@example.test', '/mentor');
  const mentorId = (await session(page)).user.id as string;
  await expect(page.getByRole('link', { name: 'Minha carteira', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Completar meu perfil', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Informações públicas', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Nome profissional', { exact: true })).toBeFocused();
  await page.getByLabel('Nome profissional', { exact: true }).fill('Mentora de ensaio');
  await action(page, own, 'PUT', 'Salvar rascunho');
  await page.reload();
  await expect(page.getByLabel('Nome profissional', { exact: true })).toHaveValue('Mentora de ensaio');
  const initial = await profile();
  assert.equal(initial.profile.revision, 1);
  assert.equal(initial.published, null);
  const visitorContext = await browser.newContext(),
    visitor = observe(await visitorContext.newPage());
  assert.equal((await visitor.request.get(`${base}/api/marketplace/mentors/${mentorId}`)).status(), 404);
  await page
    .getByLabel('Apresentação', { exact: true })
    .fill('Ajudo a organizar ideias e preparar apresentações com exemplos concretos.');
  await page.getByLabel('Especialidades, uma por linha', { exact: true }).fill('Clareza\nApresentações');
  await page.getByLabel('Idiomas, um por linha', { exact: true }).fill('Português');
  await page
    .getByLabel('Experiência declarada, opcional', { exact: true })
    .fill('Experiência sintética declarada para este roteiro.');
  await page.getByRole('checkbox', { name: 'On-line', exact: true }).check();
  await page.getByRole('checkbox', { name: 'Aula particular', exact: true }).check();
  const image = join(fixture.root, 'imagem-sintetica.png');
  await sharp({ create: { width: 200, height: 160, channels: 3, background: '#6e8553' } })
    .png()
    .toFile(image);
  async function upload(label: string, kind: string) {
    const waiting = page.waitForResponse(
      (response) => new URL(response.url()).pathname === assets && response.request().method() === 'POST',
    );
    await page.getByLabel(label, { exact: true }).setInputFiles(image);
    const response = await waiting;
    assert.equal(response.status(), 201);
    const asset = (await response.json()).asset;
    assert.equal(asset.kind, kind);
    assert.equal(asset.contentType, 'image/webp');
    assert.equal(asset.available, true);
    return asset as { id: string };
  }
  await upload('Selecionar foto', 'avatar');
  const proof = await upload('Adicionar comprovação', 'proof');
  assert.equal(
    (await profile()).profile.revision,
    initial.profile.revision,
    'Upload não deve avançar revisão de texto',
  );
  assert.equal((await visitor.request.get(`${base}${assets}/${proof.id}`)).status(), 401);
  assert.equal(
    (await visitor.request.get(`${base}/api/marketplace/mentors/${mentorId}/avatar`)).status(),
    404,
  );
  await action(page, own, 'PUT', 'Salvar rascunho');
  await page.getByRole('button', { name: 'Ver prévia pública', exact: true }).click();
  await expect(page.locator('.mentor-draft-preview')).not.toContainText('Conta sintética privada');
  await expect(page.locator('.mentor-draft-preview')).not.toContainText('mentor-av06@example.test');
  await action(page, `${own}/submit`, 'POST', 'Enviar para análise');
  await expect(page.getByLabel('Apresentação', { exact: true })).toBeDisabled();
  await expect(page.getByLabel('Selecionar foto', { exact: true })).toBeDisabled();
  const submitted = await profile();
  assert.equal(submitted.application.status, 'pending');
  assert.equal(submitted.published, null);

  step = 'curadoria rejeita e mentor corrige';
  const operatorContext = await browser.newContext(),
    operatorPage = observe(await operatorContext.newPage());
  await login(operatorPage, centralBase, operator.email, '/backoffice');
  await operatorPage.getByRole('link', { name: 'Mentores', exact: true }).click();
  await expect(
    operatorPage.getByRole('heading', { name: 'Candidaturas de mentores', exact: true }),
  ).toBeVisible();
  await operatorPage.locator('.mentor-queue-row').filter({ hasText: 'Mentora de ensaio' }).click();
  const operatorPath = `/api/backoffice/marketplace/mentor-profiles/${mentorId}`;
  const operatorProof = await operatorPage.request.get(`${centralBase}${operatorPath}/assets/${proof.id}`);
  assert.equal(operatorProof.status(), 200);
  assert.match(operatorProof.headers()['cache-control'], /no-store/);
  assert.equal(operatorProof.headers()['content-type'], 'image/webp');
  await operatorPage
    .getByLabel('Motivo da decisão', { exact: true })
    .fill('Motivo privado: explique melhor o tipo de apresentação.');
  await action(operatorPage, `${operatorPath}/decisions`, 'POST', 'Solicitar correção');
  await page.reload();
  await expect(page.getByText(/Motivo privado: explique melhor/)).toBeVisible();
  await expect(page.getByLabel('Apresentação', { exact: true })).toBeEnabled();
  await page
    .getByLabel('Apresentação', { exact: true })
    .fill('Ajudo a organizar ideias para reuniões e apresentações profissionais com exemplos concretos.');
  await action(page, own, 'PUT', 'Salvar rascunho');
  await action(page, `${own}/submit`, 'POST', 'Enviar para análise');
  await operatorPage.reload();
  await operatorPage
    .getByLabel('Motivo da decisão', { exact: true })
    .fill('Perfil revisado; experiência permanece declarada.');
  await action(operatorPage, `${operatorPath}/decisions`, 'POST', 'Aprovar perfil');
  await page.reload();
  await expect(page.getByText('Cadastro aprovado', { exact: true })).toBeVisible();
  const approved = await profile();
  const publicResponse = await visitor.request.get(`${base}/api/marketplace/mentors/${mentorId}`);
  assert.equal(publicResponse.status(), 200);
  const published = (await publicResponse.json()).mentor;
  assert.deepEqual(
    Object.keys(published).sort(),
    [
      'mentorId',
      'displayName',
      'bio',
      'specialties',
      'languages',
      'declaredExperience',
      'formats',
      'serviceCapabilities',
      'avatarUrl',
    ].sort(),
  );
  assert.equal(published.avatarUrl, `/api/marketplace/mentors/${mentorId}/avatar`);
  const publicPhoto = await visitor.request.get(`${base}${published.avatarUrl}`);
  assert.equal(publicPhoto.status(), 200);
  assert.match(publicPhoto.headers()['cache-control'], /no-store/);
  await visitor.goto(`${base}/mentors`);
  await visitor.getByRole('link', { name: 'Conhecer perfil', exact: true }).click();
  await expect(
    visitor.getByRole('heading', { level: 1, name: 'Mentora de ensaio', exact: true }),
  ).toBeVisible();
  await expect(visitor.locator('body')).not.toContainText('Motivo privado:');
  await expect(visitor.locator('body')).not.toContainText('mentor-av06@example.test');
  await expect(visitor.locator('body')).not.toContainText('Conta sintética privada');
  assert.equal((await visitor.request.get(`${base}${assets}/${proof.id}`)).status(), 401);

  step = 'CAS do rascunho e revisão independente da publicação';
  const otherTab = observe(await context.newPage());
  await otherTab.goto(`${base}/mentor/profile`);
  await page
    .getByLabel('Apresentação', { exact: true })
    .fill('Rascunho que deve permanecer após um conflito.');
  await otherTab
    .getByLabel('Apresentação', { exact: true })
    .fill('Nova apresentação revisada em outra aba, ainda sem aprovação pública.');
  await action(otherTab, own, 'PUT', 'Salvar rascunho');
  await action(page, own, 'PUT', 'Salvar rascunho', 409);
  await expect(page.getByLabel('Apresentação', { exact: true })).toHaveValue(
    'Rascunho que deve permanecer após um conflito.',
  );
  await expect(page.getByRole('alert')).toBeFocused();
  await page.getByRole('button', { name: 'Recarregar e descartar esta edição', exact: true }).click();
  await expect(page.getByLabel('Apresentação', { exact: true })).toHaveValue(
    'Nova apresentação revisada em outra aba, ainda sem aprovação pública.',
  );
  await otherTab.close();
  await sharp({ create: { width: 160, height: 160, channels: 3, background: '#c96037' } })
    .png()
    .toFile(image);
  await upload('Selecionar foto', 'avatar');
  await action(page, own, 'PUT', 'Salvar rascunho');
  await action(page, `${own}/submit`, 'POST', 'Enviar para análise');
  assert.deepEqual(
    await (await visitor.request.get(`${base}${published.avatarUrl}`)).body(),
    await publicPhoto.body(),
  );
  assert.equal((await profile()).application.status, 'approved');
  assert.equal((await profile()).profile.reviewStatus, 'pending');
  assert.equal(
    (await (await visitor.request.get(`${base}/api/marketplace/mentors/${mentorId}`)).json()).mentor.bio,
    published.bio,
  );
  await action(page, `${own}/withdraw`, 'POST', 'Retirar da análise para editar');
  await expect(page.getByLabel('Apresentação', { exact: true })).toBeEnabled();
  assert.equal((await profile()).profile.publishedRevision, approved.profile.publishedRevision);
  await action(page, `${own}/submit`, 'POST', 'Enviar para análise');
  await operatorPage.goto(`${centralBase}/backoffice/mentors`);
  await operatorPage.locator('.mentor-queue-row').filter({ hasText: 'Mentora de ensaio' }).click();
  const staleOperator = observe(await operatorContext.newPage());
  await staleOperator.goto(`${centralBase}/backoffice/mentors/${mentorId}`);
  await staleOperator
    .getByLabel('Motivo da decisão', { exact: true })
    .fill('Decisão obsoleta para testar concorrência.');
  await operatorPage
    .getByLabel('Motivo da decisão', { exact: true })
    .fill('Ajuste privado solicitado na nova versão.');
  await action(operatorPage, `${operatorPath}/decisions`, 'POST', 'Solicitar correção');
  await action(staleOperator, `${operatorPath}/decisions`, 'POST', 'Aprovar perfil', 409);
  await expect(staleOperator.getByLabel('Motivo da decisão', { exact: true })).toHaveValue(
    'Decisão obsoleta para testar concorrência.',
  );
  await staleOperator.close();
  assert.equal(
    (await (await visitor.request.get(`${base}/api/marketplace/mentors/${mentorId}`)).json()).mentor.bio,
    published.bio,
  );

  step = 'mesma conta ganha área cliente sem duplicar benefício';
  const oldContext = await browser.newContext({ storageState: await context.storageState() });
  await page.goto(`${base}/mentor/account`);
  await page.getByRole('link', { name: 'Ativar área de cliente', exact: true }).click();
  await page.getByLabel('Senha atual', { exact: true }).fill('senha incorreta');
  await action(page, '/api/auth/enable-client', 'POST', 'Confirmar e ativar cliente', 401);
  assert.equal((await session(page)).user.id, mentorId);
  await page.getByLabel('Senha atual', { exact: true }).fill(testPassword);
  await action(page, '/api/auth/enable-client', 'POST', 'Confirmar e ativar cliente');
  await expect(page).toHaveURL(`${base}/app/today`);
  assert.equal((await session(page)).user.id, mentorId);
  assert.equal((await oldContext.request.get(`${base}/api/auth/session`)).status(), 401);
  await oldContext.close();
  const balance = (
    await db.query('SELECT balance,reserved FROM wallets WHERE org_id=$1 AND user_id=$2', [
      org.orgId,
      mentorId,
    ])
  ).rows[0];
  assert.deepEqual(balance, { balance: 1, reserved: 0 });
  await page.getByRole('link', { name: 'Área de mentor', exact: true }).click();
  await expect(page).toHaveURL(`${base}/mentor`);
  await page.getByRole('link', { name: 'Área de cliente', exact: true }).click();
  await expect(page).toHaveURL(`${base}/app/today`);
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS total FROM wallet_entries WHERE user_id=$1 AND source='initial'",
        [mentorId],
      )
    ).rows[0].total,
    1,
  );
  const client = await fixture.seedUser({ password: testPassword }),
    clientContext = await browser.newContext(),
    clientPage = observe(await clientContext.newPage());
  await login(clientPage, base, client.email, '/app/today');
  await clientPage.goto(`${base}/register/mentor`);
  await expect(clientPage).toHaveURL(`${base}/account/profiles?enable=mentor`);
  await clientPage.getByLabel('Senha atual', { exact: true }).fill(testPassword);
  await action(clientPage, '/api/auth/enable-mentor', 'POST', 'Confirmar e ativar mentor');
  await expect(clientPage).toHaveURL(`${base}/mentor`);
  assert.equal((await session(clientPage)).user.id, client.userId);
  assert.equal(
    (await db.query('SELECT balance FROM wallets WHERE user_id=$1', [client.userId])).rows[0].balance,
    1,
  );
  assert.equal((await clientPage.request.get(`${base}${assets}/${proof.id}`)).status(), 404);
  await clientContext.close();

  step = 'suspensão revoga publicação sem bloquear área cliente';
  await operatorPage.reload();
  await operatorPage
    .getByLabel('Motivo da decisão', { exact: true })
    .fill('Suspensão sintética para conferir a visibilidade.');
  await action(operatorPage, `${operatorPath}/decisions`, 'POST', 'Suspender mentor');
  assert.equal((await visitor.request.get(`${base}/api/marketplace/mentors/${mentorId}`)).status(), 404);
  assert.equal((await visitor.request.get(`${base}${published.avatarUrl}`)).status(), 404);
  await visitor.reload();
  await expect(
    visitor.getByRole('heading', { level: 1, name: 'Mentora de ensaio', exact: true }),
  ).toHaveCount(0);
  await page.goto(`${base}/mentor/profile`);
  await expect(page.getByText('Participação suspensa', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Apresentação', { exact: true })).toBeDisabled();
  await page.getByRole('link', { name: 'Área de cliente', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hoje', exact: true })).toBeVisible();
  await operatorPage
    .getByLabel('Motivo da decisão', { exact: true })
    .fill('Reabrir para uma nova análise sem republicar automaticamente.');
  await action(operatorPage, `${operatorPath}/decisions`, 'POST', 'Reabrir candidatura');
  assert.equal((await visitor.request.get(`${base}/api/marketplace/mentors/${mentorId}`)).status(), 404);
  await page.goto(`${base}/mentor/profile`);
  await expect(page.getByLabel('Apresentação', { exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Ver histórico da candidatura', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Histórico da candidatura', exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await mkdir(resolve('.data'), { recursive: true });
  await page.getByRole('heading', { name: 'Informações públicas', exact: true }).focus();
  await page.screenshot({ path: resolve('.data/av06-mentor-mobile.png'), fullPage: true });
  const caps = await page.request.get(`${base}/api/marketplace/capabilities`);
  const capability = await caps.json();
  assert.equal(capability.capabilities.publishOffers, false);
  assert.deepEqual(capability.services, { private_lesson: true, human_review: true, development_mentoring: true });
  assert.deepEqual(pageErrors, []);
  await writeFile(
    artifact,
    JSON.stringify(
      {
        ok: true,
        phase: 'AV06',
        head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        recordedAt: new Date().toISOString(),
        syntheticOnly: true,
        browser: 'Chromium',
        profileCorrection: true,
        privateAssets: true,
        publicAllowlist: true,
        concurrentDraftPreserved: true,
        concurrentDecisionRejected: true,
        previousPublicationPreserved: true,
        suspensionHidesAvatar: true,
        dualSameIdentity: true,
        oneInitialCredit: true,
        sessionRotation: true,
        keyboard: true,
        pageErrors,
        screenshots: ['av06-mentor-mobile.png'],
      },
      null,
      2,
    ),
  );
  process.stdout.write(
    'AV06: candidatura, imagens privadas, aprovação, correção, revisão concorrente, publicação, suspensão e conta dupla passaram.\n',
  );
  await context.close();
  await visitorContext.close();
  await operatorContext.close();
} catch (cause) {
  const alerts = await activePage
    ?.getByRole('alert')
    .allTextContents()
    .catch(() => []);
  const error = redact(
    `${step}: ${cause instanceof Error ? cause.message : String(cause)}; alerta=${alerts}; pageerrors=${pageErrors.join(',')}`,
  );
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(
    artifact,
    JSON.stringify({ ok: false, phase: 'AV06', recordedAt: new Date().toISOString(), error }, null, 2),
  );
  process.stderr.write(`AV06: ${error}\n`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
}
