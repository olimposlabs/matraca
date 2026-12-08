import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
import { defaultLoginTips } from '../server/login-tip-content.js';
import { createPasswordFixture } from '../tests/password-identity-fixture.js';

const port = 3053;
const previousPort = process.env.APP_PUBLIC_PORT;
process.env.APP_PUBLIC_PORT = String(port);
const fixture = await createPasswordFixture({ host: 'login-tips-matraca.localhost' });

try {
  await fixture.app.listen({ host: '127.0.0.1', port });
  const browser = await chromium.launch({ channel: 'chromium', headless: true,
    args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
  const errors: string[] = [];
  const origin = `http://${fixture.org.host}:${port}`;
  const initial = defaultLoginTips[0].title;
  const next = defaultLoginTips[1].title;
  try {
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 },
      timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce' });
    const login = await phone.newPage();
    login.on('pageerror', error => errors.push(error.message));
    await login.clock.setFixedTime(new Date('2026-12-08T12:00:00Z'));
    let releaseContext = () => {};
    const contextGate = new Promise<void>(resolve => { releaseContext = resolve; });
    await login.route('**/api/context', async route => {
      await contextGate;
      await route.continue();
    });
    try {
      await login.goto(origin + '/login', { waitUntil: 'domcontentloaded' });
      const formEmail = login.getByLabel('Seu e-mail', { exact: true });
      const tips = login.getByRole('region', { name: 'Dicas de oratória', exact: true });
      await expect(formEmail).toBeEditable();
      await expect(login.getByLabel('Sua senha', { exact: true })).toBeEditable();
      await expect(login.getByText(/bom dia/i).first()).toBeVisible();
      await expect(tips.getByText(initial, { exact: true })).toBeVisible();
      await expect(tips.getByText('1 de 10', { exact: true })).toBeVisible();
      const formEnd = await login.locator('.auth-card').boundingBox();
      const carouselTop = await tips.boundingBox();
      assert.ok(formEnd && carouselTop && carouselTop.y >= formEnd.y + formEnd.height);
      assert.equal(await login.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await mkdir('.data', { recursive: true });
      await login.screenshot({ path: '.data/login-tips-mobile.png', fullPage: true });

      await formEmail.fill('entrada-sintetica@example.test');
      const published = login.waitForResponse(response => new URL(response.url()).pathname === '/api/login-tips').catch(() => null);
      releaseContext();
      assert.equal((await published)?.status(), 200);
      await expect(formEmail).toHaveValue('entrada-sintetica@example.test');
      await tips.getByRole('button', { name: 'Próxima dica', exact: true }).click();
      await expect(tips.getByText(next, { exact: true })).toBeVisible();
      await tips.getByRole('button', { name: 'Dica anterior', exact: true }).click();
      await expect(tips.getByText(initial, { exact: true })).toBeVisible();
    } finally { releaseContext(); }
    await phone.close();

    const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'no-preference' });
    const carousel = await desktop.newPage();
    carousel.on('pageerror', error => errors.push(error.message));
    await carousel.goto(origin + '/login', { waitUntil: 'domcontentloaded' });
    const tips = carousel.getByRole('region', { name: 'Dicas de oratória', exact: true });
    await expect(tips).toBeInViewport();
    await expect(carousel.getByLabel('Seu e-mail', { exact: true })).toBeInViewport();
    await expect(tips.locator('.login-tips-segment')).toHaveCount(10);
    await expect(tips.locator('.login-tips-progress')).toHaveCSS('animation-duration', '6s');
    await carousel.screenshot({ path: '.data/login-tips-desktop.png', fullPage: true });
    await expect(tips.getByText(next, { exact: true })).toBeVisible({ timeout: 10_000 });
    await tips.getByRole('button', { name: 'Pausar dicas', exact: true }).click();
    await expect(tips.getByRole('button', { name: 'Retomar dicas', exact: true })).toBeEnabled();
    await expect(tips.locator('.login-tips-progress')).toHaveCSS('animation-play-state', 'paused');
    await desktop.close();

    const adminTenant = await fixture.tenant('backoffice', 'login-tips-backoffice.localhost');
    const admin = await fixture.seedUser({ org: adminTenant, roles: ['operator'] });
    const adminOrigin = `http://${adminTenant.host}:${port}`;
    const operator = await browser.newContext({ reducedMotion: 'reduce' });
    const token = (await fixture.seedSession(admin)).slice('matraca_session='.length);
    await operator.addCookies([{ name: 'matraca_session', value: token, url: adminOrigin, httpOnly: true }]);
    const editor = await operator.newPage();
    editor.on('pageerror', error => errors.push(error.message));
    await editor.goto(adminOrigin + '/backoffice');
    await editor.getByRole('link', { name: 'Dicas de login', exact: true }).click();
    await expect(editor.getByRole('heading', { name: 'Dicas de login', exact: true })).toBeVisible();
    const first = editor.getByRole('group', { name: 'Dica 1', exact: true });
    await editor.getByRole('button', { name: 'Adicionar dica', exact: true }).click();
    const added = editor.getByRole('group', { name: 'Dica 11', exact: true });
    await expect(added.getByLabel('Título', { exact: true })).toBeFocused();
    await added.getByRole('button', { name: 'Remover dica 11', exact: true }).click();
    await expect(added).toHaveCount(0);
    const customTitle = 'Dica de teste publicada';
    await first.getByLabel('Título', { exact: true }).fill(customTitle);
    await first.getByRole('button', { name: 'Descer dica 1', exact: true }).click();
    await expect(first.getByLabel('Título', { exact: true })).toHaveValue(next);
    const third = editor.getByRole('group', { name: 'Dica 3', exact: true });
    await third.getByLabel('Visível no carrossel', { exact: true }).uncheck();
    const saved = editor.waitForResponse(response => response.request().method() === 'PUT'
      && new URL(response.url()).pathname === '/api/backoffice/login-tips');
    await editor.getByRole('button', { name: 'Publicar alterações', exact: true }).click();
    assert.equal((await saved).status(), 200);
    await expect(editor.getByText('Alterações publicadas.', { exact: true })).toBeVisible();
    await editor.reload();
    await expect(third.getByLabel('Visível no carrossel', { exact: true })).not.toBeChecked();
    await expect(editor.getByRole('group', { name: 'Dica 2', exact: true }).getByLabel('Título', { exact: true })).toHaveValue(customTitle);

    const guest = await browser.newContext({ reducedMotion: 'reduce' });
    const publicLogin = await guest.newPage();
    publicLogin.on('pageerror', error => errors.push(error.message));
    await publicLogin.goto(origin + '/login');
    const updated = publicLogin.getByRole('region', { name: 'Dicas de oratória', exact: true });
    await expect(updated.getByText(next, { exact: true })).toBeVisible();
    await expect(updated.getByText('1 de 9', { exact: true })).toBeVisible();
    await updated.getByRole('button', { name: 'Próxima dica', exact: true }).click();
    await expect(updated.getByText(customTitle, { exact: true })).toBeVisible();
    assert.deepEqual(errors, []);
    process.stdout.write('Login disponível com consulta pendente, carrossel acessível e catálogo publicado pelo backoffice.\n');
  } finally { await browser.close(); }
} finally {
  await fixture.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
}
