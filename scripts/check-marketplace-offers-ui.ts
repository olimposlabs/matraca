import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { HTTPMethods } from 'fastify';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import type { MentorProfileView, ProfessionalProfile } from '../server/mentor-profiles.js';
import type { OwnOffer } from '../server/mentor-offers.js';
import type { OfferService } from '../server/mentor-offer-schema.js';
import {
  createPasswordFixture,
  passwordHeaders,
  testPassword,
  type PasswordUser,
} from '../tests/password-identity-fixture.js';

const port = 3025,
  base = `http://av03-matraca.localhost:${port}`;
const own = '/api/marketplace/me/offers',
  profilePath = '/api/marketplace/me/mentor-profile';
const artifact = resolve('.data/av07-marketplace-offers-results.json');
const previousPort = process.env.APP_PUBLIC_PORT;
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined, browser: Browser | undefined;
let step = 'preparação';
const errors: string[] = [];
const redact = (value: string) =>
  value.replaceAll(testPassword, '[REDACTED]').replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({ host: 'av03-matraca.localhost' });
  const { app, db, org } = fixture;
  const central = await fixture.tenant('backoffice', 'av03-backoffice.localhost');
  const partner = await fixture.tenant('partner', 'av03-partner.localhost');
  const mentor = await fixture.seedUser({
    roles: ['mentor'],
    name: 'Conta privada AV07',
    password: testPassword,
  });
  const pendingMentor = await fixture.seedUser({ roles: ['mentor'], password: testPassword });
  const operator = await fixture.seedUser({ org: central, roles: ['operator'], password: testPassword });
  for (const user of [mentor, pendingMentor])
    await db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [org.orgId, user.userId]);
  const sessions = new Map<string, string>();
  for (const user of [mentor, operator]) sessions.set(user.userId, await fixture.seedSession(user));
  async function call(user: PasswordUser, path: string, method: HTTPMethods = 'GET', payload?: object) {
    const result = await app.inject({
      method,
      url: path,
      headers: passwordHeaders(user, sessions.get(user.userId)!),
      payload,
    });
    assert.equal(result.statusCode, 200, `${method} ${path} → ${result.statusCode}`);
    return result;
  }
  const professional: ProfessionalProfile = {
    displayName: 'Mentora do ensaio AV07',
    bio: 'Ajudo pessoas a organizar ideias e preparar apresentações claras.',
    specialties: ['Apresentações', 'Clareza'],
    languages: ['Português', 'English'],
    declaredExperience: 'Experiência sintética declarada.',
    formats: ['online', 'in_person'],
    serviceCapabilities: ['private_lesson', 'human_review', 'development_mentoring'],
  };
  await call(mentor, profilePath, 'PUT', {
    expectedRevision: 0,
    draft: professional,
    avatarAssetId: null,
    proofAssetIds: [],
  });
  async function profile() {
    return (await call(mentor, profilePath)).json<MentorProfileView>();
  }
  async function submitProfile() {
    const value = await profile();
    await call(mentor, `${profilePath}/submit`, 'POST', {
      expectedRevision: value.profile.revision,
      expectedApplicationRevision: value.application.revision,
    });
  }
  async function decide(action: 'approve' | 'suspend' | 'reopen') {
    const value = await profile();
    await call(operator, `/api/backoffice/marketplace/mentor-profiles/${mentor.userId}/decisions`, 'POST', {
      expectedRevision: value.profile.revision,
      expectedApplicationRevision: value.application.revision,
      action,
      reason: 'Decisão sintética para o teste de ofertas.',
    });
  }
  await submitProfile();
  await decide('approve');
  const walletBefore = (
    await db.query('SELECT count(*)::int AS total FROM wallet_entries WHERE user_id=$1', [mentor.userId])
  ).rows[0].total;
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'],
  });
  const observe = (page: Page) => {
    page.on('pageerror', (cause) => errors.push(redact(cause.message)));
    return page;
  };
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
  const page = observe(await context.newPage());
  const visitor = observe(await (await browser.newContext()).newPage());
  async function action(target: Page, path: string, method: string, label: string, status = 200) {
    step = `${method} ${path} → ${status}`;
    const pending = target.waitForResponse(
      (response) => new URL(response.url()).pathname === path && response.request().method() === method,
    );
    await target.getByRole('button', { name: label, exact: true }).click();
    const response = await pending;
    assert.equal(response.status(), status, step);
    return response;
  }
  async function login(target: Page, user: PasswordUser) {
    await target.goto(`${base}/login`);
    await target.getByLabel('Seu e-mail', { exact: true }).fill(user.email);
    await target.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await action(target, '/api/auth/login', 'POST', 'Entrar');
    await expect(target).toHaveURL(`${base}/mentor`);
  }
  await login(page, mentor);
  await page.getByRole('link', { name: 'Minhas ofertas', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Minhas ofertas', exact: true })).toBeVisible();
  const publicOffer = async (id: string) => {
    const response = await visitor.request.get(`${base}/api/marketplace/offers/${id}`);
    assert.equal(response.status(), 200);
    return (await response.json()).offer;
  };
  const ownOffer = async (id: string): Promise<OwnOffer> => {
    const response = await page.request.get(`${base}${own}/${id}`);
    assert.equal(response.status(), 200);
    return (await response.json()).offer;
  };
  const ids: Record<string, string> = {};
  for (const [type, title, price] of [
    ['private_lesson', 'Aula para apresentação', '200,00'],
    ['human_review', 'Avaliação humana da fala', '149,90'],
    ['development_mentoring', 'Mentoria com plano de prática', '900,00'],
  ] as const satisfies readonly (readonly [OfferService, string, string])[]) {
    step = `criação de ${type}`;
    await page.goto(`${base}/mentor/offers/new?service=${type}`);
    await expect(page.getByRole('heading', { name: 'Condições da oferta', exact: true })).toBeFocused();
    await expect(page.getByLabel('Preço do serviço em reais')).toHaveValue('');
    await page.getByLabel('Título da oferta', { exact: true }).fill(title);
    const created = (await (await action(page, own, 'POST', 'Salvar rascunho', 201)).json())
      .offer as OwnOffer;
    ids[type] = created.id;
    await expect(page).toHaveURL(`${base}/mentor/offers/${created.id}`);
    await page.reload();
    await expect(page.getByLabel('Título da oferta', { exact: true })).toHaveValue(title);
    if (type === 'private_lesson') {
      await action(page, `${own}/${created.id}`, 'PUT', 'Salvar e revisar');
      await expect(page).toHaveURL(`${base}/mentor/offers/${created.id}/preview`);
      await expect(
        page.getByRole('heading', { name: 'Confira os campos pendentes', exact: true }),
      ).toBeVisible();
      await expect(page.getByRole('button', { name: 'Publicar oferta', exact: true })).toHaveCount(0);
      await page.getByRole('link', { name: 'Voltar à edição', exact: true }).first().click();
      await page.getByLabel('Preço do serviço em reais').fill('12,345');
      await page.getByRole('button', { name: 'Salvar rascunho', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('duas casas decimais');
    }
    await page
      .getByLabel('Descrição do serviço', { exact: true })
      .fill(`Serviço sintético de ${title.toLowerCase()} com escopo definido para este ensaio.`);
    await page.getByLabel('Objetivos do serviço, um por linha').fill('Preparar uma apresentação clara');
    await page
      .getByLabel('O que está incluído, um item por linha')
      .fill('Atendimento descrito na oferta\nResumo e próximo passo');
    await page
      .getByLabel('O que o cliente precisa fornecer, um item por linha')
      .fill('Objetivo e contexto da fala');
    await page.getByLabel('O que não está incluído, um item por linha').fill('Acompanhamento ilimitado');
    await page.getByLabel('Preço do serviço em reais').fill(price);
    await page
      .getByLabel('Idioma do serviço', { exact: true })
      .selectOption(type === 'human_review' ? 'English' : 'Português');
    await page
      .getByLabel('Formato do serviço', { exact: true })
      .selectOption(type === 'private_lesson' ? 'in_person' : 'online');
    if (type !== 'development_mentoring')
      await page.getByLabel('Disponível a partir de, opcional').fill('2026-12-01');
    await action(page, `${own}/${created.id}`, 'PUT', 'Salvar e revisar');
    await expect(page).toHaveURL(`${base}/mentor/offers/${created.id}/preview`);
    await expect(page.getByRole('heading', { name: 'Confira sua oferta', exact: true })).toBeFocused();
    await expect(
      page.getByText('Créditos de avaliação por IA são separados.', { exact: false }),
    ).toBeVisible();
    await action(page, `${own}/${created.id}/publish`, 'POST', 'Publicar oferta');
    await expect(page).toHaveURL(`${base}/mentor/offers/${created.id}`);
    await expect(page.getByText('Visível no catálogo', { exact: true })).toBeVisible();
    const published = await publicOffer(created.id);
    assert.equal(published.canContract, type !== 'development_mentoring');
    assert.equal(
      published.document.priceCents,
      type === 'private_lesson' ? 20000 : type === 'human_review' ? 14990 : 90000,
    );
    assert.deepEqual(
      Object.keys(published).sort(),
      ['id', 'version', 'mentor', 'document', 'canContract'].sort(),
    );
    assert.ok(!JSON.stringify(published).includes(mentor.email));
  }
  step = 'filtros e paginação pública';
  await visitor.goto(`${base}/offers?pageSize=2&sort=price_asc`);
  await expect(visitor.locator('.offer-card')).toHaveCount(2);
  await expect(visitor.locator('.offer-card').first()).toContainText('Avaliação humana da fala');
  await visitor.getByRole('button', { name: 'Próxima página', exact: true }).click();
  await expect(visitor.locator('.offer-card')).toHaveCount(1);
  await expect(visitor.locator('.offer-card')).toContainText('Mentoria com plano de prática');
  await visitor.getByRole('button', { name: 'Página anterior', exact: true }).click();
  await expect.poll(() => new URL(visitor.url()).searchParams.get('page')).toBe('1');
  await expect(visitor.locator('.offer-card')).toHaveCount(2);
  await visitor.getByLabel('Serviço', { exact: true }).selectOption('human_review');
  await visitor.getByLabel('Idioma', { exact: true }).fill('English');
  await visitor.getByLabel('Especialidade', { exact: true }).fill('Clareza');
  await visitor.getByLabel('Formato', { exact: true }).selectOption('online');
  await visitor.getByLabel('Preço mínimo em reais', { exact: true }).fill('149,90');
  await visitor.getByLabel('Preço máximo em reais', { exact: true }).fill('149,90');
  await visitor.getByLabel('Disponibilidade declarada até').fill('2026-12-01');
  await visitor.getByLabel('Prazo máximo em horas').fill('72');
  await visitor.getByRole('button', { name: 'Filtrar', exact: true }).click();
  await expect(visitor.locator('.offer-card')).toHaveCount(1);
  await expect(visitor.getByRole('heading', { name: 'Ofertas encontradas', exact: true })).toBeFocused();
  await visitor.reload();
  await expect(visitor.getByLabel('Preço máximo em reais', { exact: true })).toHaveValue('149,90');
  await visitor.getByLabel('Buscar serviço', { exact: true }).fill('inexistente');
  await visitor.getByRole('button', { name: 'Filtrar', exact: true }).click();
  await expect(
    visitor.getByRole('heading', { name: 'Nenhuma oferta corresponde aos filtros.', exact: true }),
  ).toBeVisible();
  await visitor.getByRole('button', { name: 'Limpar filtros', exact: true }).first().click();
  await expect(visitor.locator('.offer-card')).toHaveCount(3);
  await visitor.goto(`${base}/offers?availableBy=2026-12-01`);
  await expect(visitor.locator('.offer-card')).toHaveCount(2);
  await visitor.goto(`${base}/mentors/${mentor.userId}`);
  await visitor.getByRole('link', { name: 'Ver serviços deste mentor', exact: true }).click();
  await expect(visitor).toHaveURL(`${base}/offers?mentorId=${mentor.userId}`);
  await expect(visitor.locator('.offer-card')).toHaveCount(3);
  await visitor.getByRole('link', { name: 'Aula para apresentação', exact: true }).click();
  await expect(
    visitor.getByRole('heading', { level: 1, name: 'Aula para apresentação', exact: true }),
  ).toBeVisible();
  await expect(visitor.getByRole('link', { name: 'Entrar como cliente para continuar', exact: true })).toBeVisible();
  await expect(visitor.getByRole('button', { name: /Contratar|Comprar|Pagar/ })).toHaveCount(0);

  const lesson = ids.private_lesson;
  step = 'versões e concorrência';
  await page.goto(`${base}/mentor/offers/${lesson}`);
  const stale = observe(await context.newPage());
  await stale.goto(`${base}/mentor/offers/${lesson}`);
  await expect(stale.getByLabel('Preço do serviço em reais')).toHaveValue('200,00');
  await page.getByLabel('Preço do serviço em reais').fill('250,00');
  await action(page, `${own}/${lesson}`, 'PUT', 'Salvar rascunho');
  assert.equal((await publicOffer(lesson)).document.priceCents, 20000);
  await stale.getByLabel('Título da oferta', { exact: true }).fill('Título da aba antiga');
  await action(stale, `${own}/${lesson}`, 'PUT', 'Salvar rascunho', 409);
  await expect(stale.getByRole('alert')).toBeFocused();
  await expect(stale.getByLabel('Título da oferta', { exact: true })).toHaveValue('Título da aba antiga');
  await stale.close();
  await action(page, `${own}/${lesson}/pause`, 'POST', 'Pausar oferta');
  assert.equal((await visitor.request.get(`${base}/api/marketplace/offers/${lesson}`)).status(), 404);
  await action(page, `${own}/${lesson}/resume`, 'POST', 'Retomar versão publicada');
  assert.equal((await publicOffer(lesson)).document.priceCents, 20000);
  await action(page, `${own}/${lesson}`, 'PUT', 'Salvar e revisar');
  await expect(page).toHaveURL(`${base}/mentor/offers/${lesson}/preview`);
  await action(page, `${own}/${lesson}/publish`, 'POST', 'Publicar oferta');
  await expect(page).toHaveURL(`${base}/mentor/offers/${lesson}`);
  assert.equal((await publicOffer(lesson)).document.priceCents, 25000);
  await page.getByRole('button', { name: 'Ver versões publicadas', exact: true }).click();
  const history = page.locator('details').filter({ hasText: 'Versão 1' });
  await history.locator('summary').click();
  await expect(history.locator('.offer-price')).toContainText(/200,00/);

  step = 'arquivo terminal';
  await page.goto(`${base}/mentor/offers/${ids.human_review}`);
  await page.getByRole('button', { name: 'Arquivar oferta', exact: true }).click();
  await action(page, `${own}/${ids.human_review}/archive`, 'POST', 'Confirmar arquivo');
  await expect(page.getByLabel('Título da oferta', { exact: true })).toBeDisabled();
  assert.equal((await ownOffer(ids.human_review)).status, 'archived');
  assert.equal(
    (await visitor.request.get(`${base}/api/marketplace/offers/${ids.human_review}`)).status(),
    404,
  );

  step = 'suspensão, reapresentação e retomada explícita';
  await decide('suspend');
  assert.equal((await ownOffer(lesson)).status, 'paused');
  await visitor.goto(`${base}/offers`);
  await expect(visitor.locator('.offer-card')).toHaveCount(0);
  await page.goto(`${base}/mentor/offers/${lesson}`);
  await expect(page.getByLabel('Título da oferta', { exact: true })).toBeDisabled();
  await decide('reopen');
  await submitProfile();
  await decide('approve');
  assert.equal((await visitor.request.get(`${base}/api/marketplace/offers/${lesson}`)).status(), 404);
  await page.reload();
  await action(page, `${own}/${lesson}/resume`, 'POST', 'Retomar versão publicada');
  assert.equal((await publicOffer(lesson)).document.priceCents, 25000);
  assert.equal((await ownOffer(ids.development_mentoring)).status, 'paused');
  const pendingPage = observe(await (await browser.newContext()).newPage());
  await login(pendingPage, pendingMentor);
  await pendingPage.goto(`${base}/mentor/offers/new`);
  await expect(pendingPage.getByText('Para criar ou publicar ofertas', { exact: false })).toBeVisible();
  await expect(pendingPage.getByLabel('Título da oferta', { exact: true })).toHaveCount(0);
  await visitor.goto(`http://${partner.host}:${port}/offers`);
  await expect(
    visitor.getByRole('heading', { name: 'Serviços não disponíveis neste espaço.', exact: true }),
  ).toBeVisible();
  assert.equal(
    (await visitor.request.get(`http://${partner.host}:${port}/api/marketplace/offers`)).status(),
    404,
  );

  step = 'móvel, capacidades e ausência de efeitos financeiros';
  await visitor.setViewportSize({ width: 390, height: 844 });
  await visitor.goto(`${base}/offers`);
  await expect(visitor.locator('.offer-card')).toHaveCount(1);
  assert.ok(await visitor.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await visitor.getByLabel('Buscar serviço', { exact: true }).focus();
  await visitor.keyboard.press('Tab');
  await expect(visitor.getByLabel('Serviço', { exact: true })).toBeFocused();
  await mkdir(resolve('.data'), { recursive: true });
  await visitor.screenshot({ path: resolve('.data/av07-offers-mobile.png'), fullPage: true });
  const capabilities = await (await page.request.get(`${base}/api/marketplace/capabilities`)).json();
  assert.equal(capabilities.capabilities.publishOffers, true);
  assert.equal(capabilities.capabilities.contractServices, false);
  assert.equal(capabilities.capabilities.submitProposals, true);
  assert.equal(capabilities.capabilities.accessClientMaterials, false);
  assert.deepEqual(capabilities.services, { private_lesson: true, human_review: true, development_mentoring: false });
  assert.equal(
    (await db.query('SELECT count(*)::int AS total FROM wallet_entries WHERE user_id=$1', [mentor.userId]))
      .rows[0].total,
    walletBefore,
  );
  assert.deepEqual(errors, []);
  await writeFile(
    artifact,
    JSON.stringify(
      {
        ok: true,
        phase: 'AV07',
        recordedAt: new Date().toISOString(),
        head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        syntheticOnly: true,
        pageErrors: errors,
        screenshots: ['av07-offers-mobile.png'],
        checks: [
          'three_services',
          'incomplete_preview',
          'exact_decimal_price',
          'catalog_filters_pagination',
          'immutable_versions',
          'stale_edit_409',
          'pause_resume_old_version',
          'terminal_archive',
          'suspension_explicit_resume',
          'pending_and_partner_denied',
          'no_financial_effects',
          'mobile_keyboard',
        ],
      },
      null,
      2,
    ),
  );
  process.stdout.write('AV07 Chromium: ofertas, catálogo, versões e suspensão passaram.\n');
} catch (error) {
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(
    artifact,
    JSON.stringify({ ok: false, step, error: redact(String(error)), pageErrors: errors }, null, 2),
  );
  process.exitCode = 1;
  process.stderr.write(`AV07 Chromium falhou em ${step}: ${redact(String(error))}\n`);
} finally {
  await browser?.close();
  await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
}
