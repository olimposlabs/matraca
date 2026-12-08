import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, expect, type Browser, type Page, type Route } from '@playwright/test';
import { createPasswordFixture, registrationConfirmations, testPassword, replacementPassword, type PasswordMail, type PasswordTenant } from '../tests/password-identity-fixture.js';
import { adultAttestationLabel, pilotTermsLabel } from './password-ui-fixture.js';

// Run after npm run build. Real HTTP, Argon2, PostgreSQL and Chromium; no external mail.
// Only existing organizational/dual-profile identities are seeded. Public accounts
// and every credential/session in this script are created through the actual UI.
const port = 3021;
const previousPort = process.env.APP_PUBLIC_PORT;
const resultPath = resolve('.data/av03-password-auth-results.json');
const secrets = new Set([testPassword, replacementPassword]);
const errors: string[] = [], obsoleteCalls: string[] = [];
let step = 'preparação';
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined, browser: Browser | undefined;
const baseFor = (org: PasswordTenant) => `http://${org.host}:${port}`;
const safeError = (text: string) => [...secrets].reduce((value, secret) => value.replaceAll(secret, '[REDACTED]'), text)
  .replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]').replace(/\b\d{8}\b/gu, '[REDACTED]');

try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({ host: 'av03-matraca.localhost' });
  const { db, app, org } = fixture;
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({ channel: 'chromium', headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
  await mkdir(resolve('.data'), { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
  function observe(page: Page) {
    page.on('pageerror', error => errors.push(safeError(error.message)));
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && ['/api/auth/request', '/api/auth/register', '/api/auth/preview', '/api/auth/consume'].includes(path)) obsoleteCalls.push(path);
    });
    return page;
  }
  const page = observe(await context.newPage()), base = baseFor(org), email = 'pessoa-dos-tres-ambientes@example.test';
  async function submit(page: Page, endpoint: string, button: string, status: number) {
    step = `${endpoint} esperado ${status}`;
    assert.equal(await page.getByRole('button', { name: button, exact: true }).evaluate(element => element.closest('form')?.checkValidity() ?? true), true, 'O formulário deve permitir a submissão.');
    const response = page.waitForResponse(value => new URL(value.url()).pathname === `/api/auth/${endpoint}` && value.request().method() === 'POST');
    await page.getByRole('button', { name: button, exact: true }).click();
    const result = await response;
    assert.equal(result.status(), status, `Status do fluxo ${endpoint}`);
    return result;
  }
  async function mail(id: string, tenant = org): Promise<PasswordMail> {
    const value = (await fixture!.mail(tenant.orgId)).find(item => item.id === id);
    assert.ok(value, 'Mensagem sintética deve existir.');
    if (value.code) secrets.add(value.code);
    if (value.link) { secrets.add(value.link); secrets.add(new URL(value.link).hash.slice(1)); }
    return value;
  }
  async function login(page: Page, target: string, address: string, password = testPassword, destination = '/app/today') {
    await page.goto(`${target}/login`);
    await page.getByLabel('Seu e-mail', { exact: true }).fill(address);
    await page.getByLabel('Sua senha', { exact: true }).fill(password);
    await submit(page, 'login', 'Entrar', 200);
    await expect(page).toHaveURL(`${target}${destination}`);
  }
  async function session(page: Page, target = base) {
    const response = await page.request.get(`${target}/api/auth/session`);
    assert.equal(response.status(), 200); return response.json();
  }
  async function forgot(page: Page, tenant: PasswordTenant, address: string) {
    const before = new Set((await fixture!.mail(tenant.orgId)).map(item => item.id));
    await page.goto(`${baseFor(tenant)}/forgot-password`);
    await page.getByLabel('Seu e-mail', { exact: true }).fill(address);
    await submit(page, 'forgot-password', 'Enviar recuperação', 202);
    await expect(page.getByRole('heading', { name: 'Confira seu e-mail', exact: true })).toBeVisible();
    const found = (await fixture!.mail(tenant.orgId)).find(item => !before.has(item.id) && item.to === address && item.purpose === 'password_reset');
    assert.ok(found); return mail(found.id, tenant);
  }
  async function reset(page: Page, message: PasswordMail, password = testPassword, status = 204) {
    assert.ok(message.link);
    await page.goto(message.link);
    await expect(page.getByLabel('Nova senha', { exact: true })).toBeVisible();
    await expect.poll(() => new URL(page.url()).hash).toBe('');
    await page.getByLabel('Nova senha', { exact: true }).fill(password);
    await submit(page, 'reset-password', 'Redefinir senha', status);
    if (status === 204) await expect(page).toHaveURL(/\/login\?notice=password-reset$/u);
    else await expect(page.getByRole('alert')).toContainText('inválida ou expirada');
  }

  async function confirmRegistrationWithKeyboard(target: Page, submitLabel: string) {
    const adult = target.getByRole('checkbox', { name: adultAttestationLabel, exact: true });
    const terms = target.getByRole('checkbox', { name: pilotTermsLabel, exact: true });
    const submit = target.getByRole('button', { name: submitLabel, exact: true });
    await expect(adult).not.toBeChecked();
    await expect(terms).not.toBeChecked();
    await expect(terms).toHaveAccessibleDescription(/Pagamentos e repasses no marketplace são simulados/u);
    await submit.click();
    await expect(adult).toBeFocused();
    await target.keyboard.press('Space');
    await expect(adult).toBeChecked();
    await target.keyboard.press('Tab');
    await expect(terms).toBeFocused();
    await target.keyboard.press('Tab');
    await expect(submit).toBeFocused();
    await target.keyboard.press('Enter');
    await expect(terms).toBeFocused();
    await target.keyboard.press('Space');
    await expect(terms).toBeChecked();
    assert.equal(await target.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }

  function assertRegistrationConfirmations(payload: { adultConfirmed?: unknown; pilotTermsAccepted?: unknown }) {
    assert.deepEqual({ adultConfirmed: payload.adultConfirmed, pilotTermsAccepted: payload.pilotTermsAccepted }, registrationConfirmations);
  }

  step = 'login com organização e sessão lentas';
  const coldUser = await fixture.seedUser({ password: testPassword });
  const coldPage = observe(await context.newPage());
  let allowContext = () => {}, allowSession = () => {}, allowLogin = () => {};
  const contextGate = new Promise<void>(resolve => { allowContext = resolve; });
  const sessionGate = new Promise<void>(resolve => { allowSession = resolve; });
  const loginGate = new Promise<void>(resolve => { allowLogin = resolve; });
  let closingColdPage = false;
  const defer = (gate: Promise<void>) => async (route: Route) => {
    await gate;
    if (!closingColdPage) await route.continue();
  };
  await coldPage.route('**/api/context', defer(contextGate));
  await coldPage.route('**/api/auth/session', defer(sessionGate));
  await coldPage.route('**/api/auth/login', defer(loginGate));
  try {
    await coldPage.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
    const addressField = coldPage.getByLabel('Seu e-mail', { exact: true });
    const password = coldPage.getByLabel('Sua senha', { exact: true });
    const signup = coldPage.getByRole('link', { name: 'Criar conta de cliente', exact: true });
    await expect(signup).toHaveCount(0);
    await addressField.fill(coldUser.email);
    await password.fill(testPassword);
    const request = coldPage.waitForRequest(value => value.method() === 'POST' && value.url() === `${base}/api/auth/login`).catch(() => null);
    const response = coldPage.waitForResponse(value => value.request().method() === 'POST' && value.url() === `${base}/api/auth/login`).catch(() => null);
    await coldPage.getByRole('button', { name: 'Entrar', exact: true }).click();
    assert.ok(await request);
    await expect(coldPage.getByRole('button', { name: 'Entrando…', exact: true })).toBeDisabled();
    await expect(coldPage.locator('.auth-form')).toHaveAttribute('aria-busy', 'true');
    allowContext();
    await expect(signup).toBeVisible();
    await expect(addressField).toHaveValue(coldUser.email);
    assert.equal((await password.inputValue()) === testPassword, true);
    const sessionResponse = coldPage.waitForResponse(value => value.url() === `${base}/api/auth/session`);
    allowSession();
    assert.equal((await sessionResponse).status(), 401);
    allowLogin();
    assert.equal((await response)?.status(), 200);
    await expect(coldPage).toHaveURL(`${base}/app/today`);
    assert.equal((await session(coldPage)).user.id, coldUser.userId);
  } finally {
    closingColdPage = true;
    allowContext(); allowSession(); allowLogin();
    await coldPage.unrouteAll({ behavior: 'ignoreErrors' });
    await context.clearCookies();
    await coldPage.close();
  }

  // Blank screenshots only: no credentials, codes or reset proofs are captured.
  await page.goto(`${base}/login`);
  await expect(page.getByLabel('Sua senha', { exact: true })).toHaveAttribute('autocomplete', 'current-password');
  await expect(page.getByLabel('Seu e-mail', { exact: true })).toHaveAttribute('autocomplete', 'username');
  await expect(page.getByRole('button', { name: 'Receber link de acesso', exact: true })).toHaveCount(0);
  await page.screenshot({ path: resolve('.data/av03-login-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('link', { name: 'Criar conta de cliente', exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: resolve('.data/av03-login-mobile.png'), fullPage: true });
  await page.getByRole('link', { name: 'Criar conta de cliente', exact: true }).click();
  await page.getByLabel('Como podemos chamar você?', { exact: true }).fill('Pessoa sintética');
  await page.getByLabel('Seu e-mail', { exact: true }).fill(email);
  const passwordField = page.getByLabel('Crie sua senha', { exact: true });
  await expect(passwordField).toHaveAttribute('autocomplete', 'new-password');
  await page.evaluate(value => navigator.clipboard.writeText(value), testPassword);
  await passwordField.focus(); await page.keyboard.press('ControlOrMeta+V');
  // Compare without printing the sensitive field on an assertion failure.
  assert.equal(await passwordField.inputValue() === testPassword, true, 'Colar senha deve funcionar.');
  await page.getByRole('button', { name: 'Mostrar crie sua senha', exact: true }).click();
  await expect(passwordField).toHaveAttribute('type', 'text');
  await page.getByRole('button', { name: 'Ocultar crie sua senha', exact: true }).click();
  await expect(passwordField).toHaveAttribute('type', 'password');
  await confirmRegistrationWithKeyboard(page, 'Criar conta de cliente');
  const registered = await submit(page, 'register/client', 'Criar conta de cliente', 202);
  assertRegistrationConfirmations(registered.request().postDataJSON());
  const challengeId = (await registered.json()).challengeId as string;
  await expect(page).toHaveURL(`${base}/verify-email?challengeId=${challengeId}`);
  assert.equal((await db.query('SELECT id FROM users WHERE org_id=$1 AND email=$2', [org.orgId, email])).rowCount, 0);
  assert.equal((await page.request.get(`${base}/api/auth/session`)).status(), 401);
  const verificationCookie = (await context.cookies()).find(item => item.name === `matraca_verification_intent_${challengeId}`);
  assert.ok(verificationCookie?.httpOnly);
  assert.equal((await page.evaluate(() => document.cookie)).includes('matraca_verification_intent_'), false);
  await page.reload();
  await expect(page.getByLabel('Código de confirmação', { exact: true })).toHaveAttribute('autocomplete', 'one-time-code');
  await expect(page.getByRole('link', { name: 'Começar novamente', exact: true })).toHaveAttribute('href', '/register/client');
  const codeMail = await mail(challengeId);
  await page.getByLabel('Código de confirmação', { exact: true }).fill(codeMail.code === '00000000' ? '11111111' : '00000000');
  await submit(page, 'verify-email', 'Confirmar e-mail', 400);
  await expect(page.getByRole('alert')).toBeVisible();
  await submit(page, 'resend-code', 'Reenviar código', 202);
  await expect(page).toHaveURL(`${base}/verify-email?challengeId=${challengeId}`);
  assert.equal((await fixture.mail(org.orgId)).length, 1);
  await page.getByLabel('Código de confirmação', { exact: true }).fill(codeMail.code!);
  await submit(page, 'verify-email', 'Confirmar e-mail', 204);
  await expect(page.getByRole('heading', { name: 'E-mail confirmado', exact: true })).toBeVisible();
  assert.equal((await page.request.get(`${base}/api/auth/session`)).status(), 401);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('link', { name: 'Entrar na minha conta', exact: true }).click();
  await login(page, base, email);
  const clientId = (await session(page)).user.id as string;
  assert.equal((await db.query('SELECT balance FROM wallets WHERE user_id=$1', [clientId])).rows[0].balance, 1);
  await expect(page.getByRole('heading', { name: 'Hoje', exact: true })).toBeVisible();

  // A protected request notices revocation and clears the old identity. Returning
  // to login must remain possible without a reload/redirect loop.
  await page.getByRole('link', { name: 'Conta', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Minha conta', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Minha carteira', exact: true })).toBeVisible();
  await db.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1', [clientId]);
  await page.getByRole('link', { name: 'Minha carteira', exact: true }).click();
  await expect(page).toHaveURL(`${base}/session-expired`);
  await expect(page.getByRole('heading', { name: 'Sua sessão terminou.', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Navegação do seu espaço', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Entrar na minha conta', exact: true }).click();
  await expect(page).toHaveURL(`${base}/login`);
  await page.getByLabel('Seu e-mail', { exact: true }).fill(email);
  await page.getByLabel('Sua senha', { exact: true }).fill(replacementPassword);
  await submit(page, 'login', 'Entrar', 401);
  await expect(page.getByRole('alert')).toContainText('E-mail ou senha inválidos');
  await page.getByLabel('Sua senha', { exact: true }).fill(testPassword);
  await submit(page, 'login', 'Entrar', 200);
  await expect(page).toHaveURL(`${base}/app/today`);

  await page.getByRole('link', { name: 'Conta', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Minha conta', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Alterar senha', exact: true }).click();
  await page.getByLabel('Senha atual', { exact: true }).fill(replacementPassword);
  await page.getByLabel('Nova senha', { exact: true }).fill(replacementPassword);
  await submit(page, 'change-password', 'Alterar senha', 401);
  await expect(page.getByRole('alert')).toContainText('senha atual');
  assert.equal((await page.request.get(`${base}/api/auth/session`)).status(), 200);
  await page.getByLabel('Senha atual', { exact: true }).fill(testPassword);
  await submit(page, 'change-password', 'Alterar senha', 204);
  await expect(page).toHaveURL(`${base}/login?notice=password-changed`);
  assert.equal((await page.request.get(`${base}/api/auth/session`)).status(), 401);
  await login(page, base, email, replacementPassword);
  const secondContext = await browser.newContext();
  const secondPage = observe(await secondContext.newPage());
  await login(secondPage, base, email, replacementPassword);
  const previousRecovery = await forgot(page, org, email);
  await page.goto(previousRecovery.link!);
  const resetPassword = page.getByLabel('Nova senha', { exact: true });
  const resetButton = page.getByRole('button', { name: /^(Redefinir senha|Aguarde…)$/u });
  await expect(resetPassword).toBeVisible();
  await expect.poll(() => new URL(page.url()).hash).toBe('');
  // Hold the previous submission while a newer link is opened in the same tab.
  let allowPreviousReset = () => {};
  const previousResetGate = new Promise<void>(resolve => { allowPreviousReset = resolve; });
  await page.route('**/api/auth/reset-password', async route => {
    await previousResetGate;
    await route.continue();
  }, { times: 1 });
  const previousResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/reset-password'
    && response.request().method() === 'POST').catch(() => null);
  let recovery: PasswordMail;
  try {
    await resetPassword.fill(replacementPassword);
    await resetButton.click();
    await expect(resetButton).toBeDisabled();
    recovery = await forgot(secondPage, org, email);
    step = 'novo link de recuperação na mesma aba';
    assert.equal(await page.goto(recovery.link!), null, 'O novo link usa o documento já aberto.');
    await expect.poll(() => new URL(page.url()).hash).toBe('');
    await expect(resetPassword).toHaveValue('');
    await expect(resetButton).toBeDisabled();
  } finally { allowPreviousReset(); }
  assert.equal((await previousResponse)?.status(), 400);
  await expect(resetButton).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  assert.equal((await session(page)).user.id, clientId, 'GET de recuperação não altera a sessão.');
  assert.equal((await db.query('SELECT consumed_at FROM identity_challenges WHERE id=$1', [recovery.id])).rows[0].consumed_at, null);
  await resetPassword.fill(testPassword);
  await submit(page, 'reset-password', 'Redefinir senha', 204);
  await expect(page).toHaveURL(`${base}/login?notice=password-reset`);
  assert.equal((await page.request.get(`${base}/api/auth/session`)).status(), 401);
  assert.equal((await secondPage.request.get(`${base}/api/auth/session`)).status(), 401);
  await reset(page, recovery, replacementPassword, 400);
  const expiring = await forgot(page, org, email);
  await db.query("UPDATE identity_challenges SET created_at=clock_timestamp()-interval '30 minutes', expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [expiring.id]);
  await reset(page, expiring, replacementPassword, 400);
  await login(page, base, email);
  assert.equal((await session(page)).user.id, clientId);
  assert.equal((await db.query("SELECT count(*)::int AS total FROM wallet_entries WHERE user_id=$1 AND source='initial'", [clientId])).rows[0].total, 1);
  await secondContext.close();

  // Mentor signup has no implicit student capability or wallet.
  const mentorContext = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const mentorPage = observe(await mentorContext.newPage());
  await mentorPage.goto(`${base}/register/mentor?intent=find_mentor`);
  await mentorPage.getByLabel('Como podemos chamar você?', { exact: true }).fill('Mentora sintética');
  await mentorPage.getByLabel('Seu e-mail', { exact: true }).fill('mentora@example.test');
  await mentorPage.getByLabel('Crie sua senha', { exact: true }).fill(testPassword);
  await confirmRegistrationWithKeyboard(mentorPage, 'Criar conta de mentor');
  const mentorResponse = await submit(mentorPage, 'register/mentor', 'Criar conta de mentor', 202);
  assertRegistrationConfirmations(mentorResponse.request().postDataJSON());
  const mentorChallengeId = (await mentorResponse.json()).challengeId as string;
  const restartMentor = mentorPage.getByRole('link', { name: 'Começar novamente', exact: true });
  await expect(restartMentor).toHaveAttribute('href', '/register/mentor?intent=find_mentor');
  await mentorPage.reload();
  await expect(restartMentor).toHaveAttribute('href', '/register/mentor?intent=find_mentor');
  await db.query("UPDATE identity_challenges SET created_at=clock_timestamp()-interval '2 minutes' WHERE id=$1", [mentorChallengeId]);
  const resentMentor = await submit(mentorPage, 'resend-code', 'Reenviar código', 202);
  const renewedMentorId = (await resentMentor.json()).challengeId as string;
  assert.notEqual(renewedMentorId, mentorChallengeId);
  await expect(mentorPage).toHaveURL(`${base}/verify-email?challengeId=${renewedMentorId}&profile=mentor&intent=find_mentor`);
  await expect(restartMentor).toHaveAttribute('href', '/register/mentor?intent=find_mentor');
  const mentorMail = await mail(renewedMentorId);
  await mentorPage.getByLabel('Código de confirmação', { exact: true }).fill(mentorMail.code!);
  await submit(mentorPage, 'verify-email', 'Confirmar e-mail', 204);
  await login(mentorPage, base, 'mentora@example.test', testPassword, '/mentor');
  const mentorId = (await session(mentorPage)).user.id as string;
  await expect(mentorPage.getByRole('heading', { name: 'Área do mentor', exact: true })).toBeVisible();
  await expect(mentorPage.getByRole('link', { name: 'Completar meu perfil', exact: true })).toBeVisible();
  await expect(mentorPage.getByRole('link', { name: 'Minha carteira', exact: true })).toHaveCount(0);
  await expect(mentorPage.getByRole('link', { name: 'Área do professor', exact: true })).toHaveCount(0);
  assert.equal((await db.query('SELECT user_id FROM wallets WHERE user_id=$1', [mentorId])).rowCount, 0);
  assert.equal(await mentorPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await mentorPage.screenshot({ path: resolve('.data/av03-mentor-mobile.png'), fullPage: true });
  await mentorContext.close();

  // Same email in all three realms remains separate; invitation preserves teacher.
  const partner = await fixture.tenant('partner', 'av03-partner.localhost'), central = await fixture.tenant('backoffice', 'av03-backoffice.localhost');
  const teacher = await fixture.seedUser({ org: partner, email, roles: ['teacher'], status: 'invited' });
  const operator = await fixture.seedUser({ org: central, email, roles: ['operator'] });
  for (const tenant of [partner, central]) {
    const isolatedContext = await browser.newContext();
    const isolatedPage = observe(await isolatedContext.newPage()), target = baseFor(tenant);
    await isolatedPage.goto(`${target}/register/mentor`);
    await expect(isolatedPage).toHaveURL(`${target}/login`);
    await expect(isolatedPage.getByRole('link', { name: 'Criar conta de cliente', exact: true })).toHaveCount(0);
    await isolatedPage.getByLabel('Seu e-mail', { exact: true }).fill(email);
    await isolatedPage.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await submit(isolatedPage, 'login', 'Entrar', 401);
    if (tenant === partner) {
      await isolatedPage.getByRole('link', { name: 'Ativar convite', exact: true }).click();
      await expect(isolatedPage.getByRole('heading', { name: 'Recebeu um convite?', exact: true })).toBeVisible();
      await isolatedPage.getByLabel('Seu e-mail', { exact: true }).fill(email);
      const invited = await submit(isolatedPage, 'request-invitation', 'Solicitar código de ativação', 202);
      const invitation = await mail((await invited.json()).challengeId, partner);
      await expect(isolatedPage).toHaveURL(`${target}/activate-invitation?challengeId=${invitation.id}`);
      await isolatedPage.reload();
      await isolatedPage.getByLabel('Código de ativação', { exact: true }).fill(invitation.code!);
      await isolatedPage.getByLabel('Crie sua senha', { exact: true }).fill(replacementPassword);
      await submit(isolatedPage, 'activate-invitation', 'Ativar minha conta', 204);
      await expect(isolatedPage.getByRole('heading', { name: 'Conta ativada', exact: true })).toBeVisible();
    } else await reset(isolatedPage, await forgot(isolatedPage, central, email), replacementPassword);
    assert.equal((await isolatedPage.request.get(`${target}/api/auth/session`)).status(), 401);
    await login(isolatedPage, target, email, replacementPassword, tenant === partner ? '/app' : '/backoffice');
    const current = await session(isolatedPage, target);
    assert.equal(current.user.id, tenant === partner ? teacher.userId : operator.userId);
    assert.equal(current.org.id, tenant.orgId);
    assert.deepEqual(current.user.roles, tenant === partner ? ['teacher'] : ['operator']);
    assert.equal((await isolatedPage.request.get(`${base}/api/auth/session`)).status(), 401);
    assert.equal((await db.query('SELECT user_id FROM wallets WHERE org_id=$1', [tenant.orgId])).rowCount, 0);
    await isolatedContext.close();
  }

  // Existing dual identity defines its first password without changing roles/ID.
  const dual = await fixture.seedUser({ roles: ['student', 'mentor'], email: 'conta-dupla@example.test' });
  await db.query("INSERT INTO mentor_applications(org_id,user_id,status) VALUES($1,$2,'draft')", [dual.orgId, dual.userId]);
  const dualContext = await browser.newContext(), dualPage = observe(await dualContext.newPage());
  await reset(dualPage, await forgot(dualPage, org, dual.email));
  assert.equal((await db.query('SELECT user_id FROM wallets WHERE user_id=$1', [dual.userId])).rowCount, 0);
  await login(dualPage, base, dual.email);
  const dualSession = await session(dualPage);
  assert.equal(dualSession.user.id, dual.userId);
  assert.deepEqual(dualSession.user.roles, ['student', 'mentor']);
  const capabilities = await (await dualPage.request.get(`${base}/api/marketplace/capabilities`)).json();
  assert.equal(capabilities.capabilities.client, true); assert.equal(capabilities.capabilities.mentor, true);
  assert.equal(capabilities.capabilities.publishOffers, false);
  await expect(dualPage.getByRole('link', { name: 'Hoje', exact: true })).toBeVisible();
  await expect(dualPage.getByRole('link', { name: 'Área do professor', exact: true })).toHaveCount(0);
  assert.equal((await db.query('SELECT user_id FROM wallets WHERE user_id=$1', [dual.userId])).rowCount, 1);
  await dualContext.close();

  const legacyContext = await browser.newContext(), legacyPage = observe(await legacyContext.newPage());
  await legacyPage.goto(`${base}/login/confirm#${'a'.repeat(43)}`);
  await expect(legacyPage.getByRole('heading', { name: 'O acesso agora é com senha.', exact: true })).toBeVisible();
  await expect.poll(() => new URL(legacyPage.url()).hash).toBe('');
  assert.equal((await legacyPage.request.get(`${base}/api/auth/session`)).status(), 401);
  await legacyPage.getByRole('link', { name: 'Definir ou recuperar minha senha', exact: true }).click();
  await expect(legacyPage).toHaveURL(`${base}/forgot-password`);
  await legacyContext.close();
  assert.deepEqual(obsoleteCalls, []); assert.deepEqual(errors, []);
  await writeFile(resultPath, JSON.stringify({ ok: true, phase: 'AV03', recordedAt: new Date().toISOString(),
    head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), browser: 'Chromium',
    syntheticOnly: true, signupProfiles: ['client', 'mentor'], realms: 3, duplicateWelcomeGrant: false,
    adultAndPilotTermsRequiredByKeyboardOnMobile: true,
    resetGetInert: true, resetReplayRejected: true, resetExpiryRejected: true, noAutomaticSession: true,
    resetLinkReplacedInSameTab: true, staleResetResponseIgnored: true, mentorSignupRestartPreserved: true,
    expiredSessionCanLoginAgain: true, invitationPreservesRole: true, dualIdentityPreserved: true,
    obsoleteApiCalls: 0, pageErrors: errors, screenshots: ['av03-login-desktop.png', 'av03-login-mobile.png', 'av03-mentor-mobile.png'],
  }, null, 2));
  process.stdout.write('AV03: cadastro cliente/mentor, código, senha, recuperação, convite, revogação, três realms, conta dupla e mobile passaram.\n');
} catch (cause) {
  const error = safeError(`${step}: ${cause instanceof Error ? cause.message : String(cause)}`);
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(resultPath, JSON.stringify({ ok: false, phase: 'AV03', recordedAt: new Date().toISOString(), error }, null, 2));
  process.stderr.write(`AV03: ${error}\n`); process.exitCode = 1;
} finally {
  await browser?.close(); await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT; else process.env.APP_PUBLIC_PORT = previousPort;
}
