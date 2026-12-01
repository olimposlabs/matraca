import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';

// Only used by isolated browser fixtures; never installed by the application seed.
export const syntheticPassword = 'Senha para o ensaio de acesso 42!';
export const adultAttestationLabel = 'Declaro que tenho 18 anos ou mais';
export const pilotTermsLabel = 'Li e aceito os termos do piloto';

export async function confirmPilotRegistration(page: Page) {
  await page.getByRole('checkbox', { name: adultAttestationLabel, exact: true }).check();
  await page.getByRole('checkbox', { name: pilotTermsLabel, exact: true }).check();
}

export function redactIdentitySecrets(message: string) {
  return message.replaceAll(syntheticPassword, '[REDACTED]')
    .replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
}

export async function passwordLogin(page: Page, base: string, email: string) {
  await page.goto(`${base}/login`);
  await page.getByLabel('Seu e-mail', { exact: true }).fill(email);
  await page.getByLabel('Sua senha', { exact: true }).fill(syntheticPassword);
  const accepted = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/auth/login');
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  assert.equal((await accepted).status(), 200);
  await expect(page).toHaveURL(/\/(app(?:\/(?:today|journey))?|mentor|backoffice)$/u);
}

/** Existing synthetic personas prove mailbox ownership through the real recovery UI. */
export async function firstPasswordLogin(page: Page, base: string, email: string, mailbox: string) {
  const context = await page.request.get(`${base}/api/context`);
  assert.equal(context.status(), 200);
  const orgId = (await context.json()).org.id as string;
  const folder = join(mailbox, orgId);
  const before = new Set(await readdir(folder).catch(() => [] as string[]));
  await page.goto(`${base}/forgot-password`);
  await page.getByLabel('Seu e-mail', { exact: true }).fill(email);
  const delivered = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/auth/forgot-password');
  await page.getByRole('button', { name: 'Enviar recuperação', exact: true }).click();
  assert.equal((await delivered).status(), 202);
  const messages = await Promise.all((await readdir(folder)).filter(file => !before.has(file)).map(async file =>
    JSON.parse(await readFile(join(folder, file), 'utf8')) as { to: string; hostname: string; purpose: string; link: string }));
  const mail = messages.find(item => item.to === email && item.hostname === new URL(base).hostname && item.purpose === 'password_reset');
  assert.ok(mail, 'Recuperação sintética deve emitir uma mensagem privada.');
  const link = new URL(mail.link);
  assert.equal(link.hostname, new URL(base).hostname);
  assert.equal(link.pathname, '/reset-password');
  link.port = new URL(base).port;
  await page.goto(link.href);
  await page.getByLabel('Nova senha', { exact: true }).fill(syntheticPassword);
  const reset = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/auth/reset-password');
  await page.getByRole('button', { name: 'Redefinir senha', exact: true }).click();
  assert.equal((await reset).status(), 204);
  await expect(page).toHaveURL(`${base}/login?notice=password-reset`);
  await page.waitForLoadState('domcontentloaded');
  assert.equal((await page.request.get(`${base}/api/auth/session`)).status(), 401);
  await passwordLogin(page, base, email);
}
