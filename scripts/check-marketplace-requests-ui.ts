import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { HTTPMethods } from 'fastify';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import type { MentorProfileView, ProfessionalProfile } from '../server/mentor-profiles.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import type { MarketplaceProposal } from '../server/marketplace-proposals.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import type { OwnBlocksPage } from '../server/marketplace-conversation-contract.js';
import {
  createPasswordFixture,
  passwordHeaders,
  testPassword,
  type PasswordUser,
} from '../tests/password-identity-fixture.js';

const port = 3026,
  base = `http://av03-matraca.localhost:${port}`;
const own = '/api/marketplace/me/requests',
  proposals = '/api/marketplace/proposals';
const artifact = resolve('.data/av08-marketplace-requests-results.json');
const previousPort = process.env.APP_PUBLIC_PORT;
const privateNote = 'ANOTACAO_PRIVADA_AV08',
  privateName = 'NOME_PRIVADO_CLIENTE_AV08';
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined, browser: Browser | undefined;
let step = 'preparação';
let clientPage: Page | undefined;
const errors: string[] = [];
const redact = (value: string) =>
  value.replaceAll(testPassword, '[REDACTED]').replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({ host: 'av03-matraca.localhost' });
  const { app, db, org } = fixture;
  const central = await fixture.tenant('backoffice', 'av03-backoffice.localhost');
  const partner = await fixture.tenant('partner', 'av03-partner.localhost');
  const client = await fixture.seedUser({ name: privateName, password: testPassword });
  const outsider = await fixture.seedUser({ password: testPassword });
  const mentors = await Promise.all(
    ['Primeira', 'Segunda'].map((name) =>
      fixture!.seedUser({ name: `${name} conta privada`, roles: ['mentor'], password: testPassword }),
    ),
  );
  const pendingMentor = await fixture.seedUser({ roles: ['mentor'], password: testPassword });
  const partnerUser = await fixture.seedUser({ org: partner, password: testPassword });
  const operator = await fixture.seedUser({ org: central, roles: ['operator'], password: testPassword });
  const sessions = new Map<string, string>();
  for (const user of [client, outsider, ...mentors, pendingMentor, partnerUser, operator])
    sessions.set(user.userId, await fixture.seedSession(user));
  async function call(
    user: PasswordUser,
    path: string,
    method: HTTPMethods = 'GET',
    payload?: object,
    status = 200,
  ) {
    const response = await app.inject({
      method,
      url: path,
      headers: passwordHeaders(user, sessions.get(user.userId)!),
      payload,
    });
    assert.equal(response.statusCode, status, `${method} ${path} → ${response.statusCode}`);
    return response;
  }
  for (const [index, mentor] of mentors.entries()) {
    await db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [
      org.orgId,
      mentor.userId,
    ]);
    const draft: ProfessionalProfile = {
      displayName: `Mentor público ${index + 1}`,
      bio: 'Ajudo pessoas a organizar ideias e apresentar propostas com clareza.',
      specialties: ['Apresentações'],
      languages: ['Português'],
      declaredExperience: 'Experiência sintética declarada.',
      formats: ['online'],
      serviceCapabilities: ['private_lesson', 'human_review', 'development_mentoring'],
    };
    const profilePath = '/api/marketplace/me/mentor-profile';
    await call(mentor, profilePath, 'PUT', {
      expectedRevision: 0,
      draft,
      avatarAssetId: null,
      proofAssetIds: [],
    });
    let view = (await call(mentor, profilePath)).json<MentorProfileView>();
    await call(mentor, `${profilePath}/submit`, 'POST', {
      expectedRevision: view.profile.revision,
      expectedApplicationRevision: view.application.revision,
    });
    view = (await call(mentor, profilePath)).json<MentorProfileView>();
    await call(operator, `/api/backoffice/marketplace/mentor-profiles/${mentor.userId}/decisions`, 'POST', {
      expectedRevision: view.profile.revision,
      expectedApplicationRevision: view.application.revision,
      action: 'approve',
      reason: 'Aprovação sintética para o roteiro AV08.',
    });
  }
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'],
  });
  async function newPage() {
    const context = await browser!.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    page.on('pageerror', (cause) => errors.push(redact(cause.message)));
    return page;
  }
  const page = await newPage(),
    mentorPages = [await newPage(), await newPage()],
    office = await newPage();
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
  async function login(target: Page, user: PasswordUser, destination: string) {
    const origin = `http://${user.host}:${port}`;
    await target.goto(`${origin}/login`);
    await target.getByLabel('Seu e-mail', { exact: true }).fill(user.email);
    await target.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await action(target, '/api/auth/login', 'POST', 'Entrar');
    await expect(target).toHaveURL(`${origin}${destination}`);
  }
  clientPage = page;
  await login(page, client, '/app/today');
  for (const [index, target] of mentorPages.entries()) await login(target, mentors[index], '/mentor');
  await login(office, operator, '/backoffice');
  const financialBefore = (
    await db.query(
      'SELECT (SELECT count(*)::int FROM wallet_entries) AS wallet, (SELECT count(*)::int FROM commerce_orders) AS orders',
    )
  ).rows[0];
  async function requestView(id: string) {
    return (await call(client, `${own}/${id}`)).json<OwnRequest>();
  }
  async function publish(id: string) {
    await expect(page).toHaveURL(`${base}/app/requests/${id}/preview`);
    await expect(
      page.getByRole('heading', { name: 'Confira o resumo para mentores', exact: true }),
    ).toBeFocused();
    await expect(page.locator('main')).not.toContainText(privateNote);
    await page.getByLabel('Conferi o resumo e autorizo sua publicação para mentores aprovados').check();
    await action(page, `${own}/${id}/publish`, 'POST', 'Publicar pedido de ajuda');
    await expect(page).toHaveURL(`${base}/app/requests/${id}`);
  }

  step = 'rascunho privado retomável';
  await page.goto(`${base}/app/requests/new?service=private_lesson`);
  await expect(page.getByRole('heading', { name: 'Prepare seu pedido de ajuda', exact: true })).toBeFocused();
  await page.getByLabel('Anotações privadas', { exact: true }).fill(privateNote);
  await page.getByLabel('Título do pedido', { exact: true }).fill('Ajuda para apresentar uma ideia');
  const created = (await (await action(page, own, 'POST', 'Salvar pedido', 201)).json()) as OwnRequest;
  const id = created.id;
  await expect(page).toHaveURL(`${base}/app/requests/${id}`);
  await page.reload();
  await expect(page.getByLabel('Anotações privadas', { exact: true })).toHaveValue(privateNote);
  await page
    .getByLabel('Objetivo para compartilhar', { exact: true })
    .fill('Quero explicar uma ideia de forma clara para uma equipe em uma reunião.');
  await page.getByLabel('Situação', { exact: true }).selectOption('presentation');
  await page
    .getByLabel('Resultado desejado, opcional', { exact: true })
    .fill('Organizar começo, desenvolvimento e conclusão.');
  await page.getByLabel('Idioma do atendimento', { exact: true }).fill('Português');
  await page.getByLabel('Orçamento máximo em reais, opcional', { exact: true }).fill('250,90');
  await page.getByLabel('Terça-feira · Noite', { exact: true }).check();
  await action(page, `${own}/${id}`, 'PUT', 'Salvar e conferir resumo');
  await publish(id);
  const published = await requestView(id);
  assert.equal(published.published?.version, 1);
  assert.equal(published.published?.summary.budgetMaxCents, 25090);
  await call(outsider, `${own}/${id}`, 'GET', undefined, 404);
  for (const user of [pendingMentor, partnerUser])
    await call(user, '/api/marketplace/requests', 'GET', undefined, 403);
  const board = (await call(mentors[0], `/api/marketplace/requests/${id}`)).json();
  for (const forbidden of [privateNote, privateName, client.email, client.userId])
    assert.ok(!JSON.stringify(board).includes(forbidden));
  await mentorPages[0].goto(`${base}/mentor/requests`);
  await expect(
    mentorPages[0].getByRole('heading', { name: 'Mural de pedidos de ajuda', exact: true }),
  ).toBeVisible();
  await mentorPages[0].getByRole('link', { name: 'Conhecer este pedido', exact: true }).click();
  await expect(mentorPages[0].locator('main')).not.toContainText(privateNote);

  const sent: MarketplaceProposal[] = [];
  async function prepareProposal(target: Page, index: number, revising = false) {
    await target.goto(
      `${base}${revising ? `/mentor/proposals/${sent[index].id}/revise` : `/mentor/requests/${id}/propose`}`,
    );
    await expect(target.getByRole('heading', { name: 'Condições da proposta', exact: true })).toBeFocused();
    if (!revising) {
      await target.getByLabel('Título da oferta', { exact: true }).fill(`Aula de clareza ${index + 1}`);
      await target
        .getByLabel('Descrição do serviço', { exact: true })
        .fill('Encontro individual para organizar uma apresentação clara, com prática e próximo passo.');
      await target.getByLabel('Objetivos do serviço, um por linha').fill('Organizar uma apresentação clara');
      await target
        .getByLabel('O que está incluído, um item por linha')
        .fill('Uma aula individual\nResumo do próximo passo');
      await target
        .getByLabel('O que o cliente precisa fornecer, um item por linha')
        .fill('Objetivo e contexto da apresentação');
      await target.getByLabel('O que não está incluído, um item por linha').fill('Acompanhamento ilimitado');
    }
    await target
      .getByLabel('Preço do serviço em reais')
      .fill(index ? '220,90' : revising ? '180,50' : '175,50');
    await target.getByLabel('Validade da proposta em horas', { exact: true }).fill('48');
    const countBefore = (await db.query('SELECT count(*)::int AS n FROM marketplace_proposal_versions'))
      .rows[0].n;
    await action(target, `/api/marketplace/requests/${id}/proposals/preview`, 'POST', 'Revisar proposta');
    await expect(
      target.getByRole('heading', { name: 'Confira a proposta antes de enviar', exact: true }),
    ).toBeFocused();
    assert.equal(
      (await db.query('SELECT count(*)::int AS n FROM marketplace_proposal_versions')).rows[0].n,
      countBefore,
    );
    await expect(target.getByRole('button', { name: /Comprar|Contratar|Pagar/ })).toHaveCount(0);
    const response = await action(
      target,
      revising ? `${proposals}/${sent[index].id}` : `/api/marketplace/requests/${id}/proposals`,
      revising ? 'PUT' : 'POST',
      revising ? 'Atualizar proposta' : 'Enviar proposta',
      revising ? 200 : 201,
    );
    const proposal = (await response.json()).proposal as MarketplaceProposal;
    await expect(target).toHaveURL(`${base}/mentor/proposals/${proposal.id}`);
    return proposal;
  }
  for (const [index, target] of mentorPages.entries()) sent.push(await prepareProposal(target, index));
  assert.equal(sent[0].document.priceCents, 17550);
  await call(mentors[1], `${proposals}/${sent[0].id}`, 'GET', undefined, 404);
  await page.goto(`${base}/app/requests/${id}/proposals`);
  await expect(page.locator('.proposal-card')).toHaveCount(2);

  step = 'notas privadas não mudam a versão pública; mudança pública exige revisão';
  await page.goto(`${base}/app/requests/${id}`);
  await page.getByLabel('Anotações privadas', { exact: true }).fill(`${privateNote} atualizada`);
  await action(page, `${own}/${id}`, 'PUT', 'Salvar e conferir resumo');
  await publish(id);
  const noteOnly = await requestView(id);
  assert.equal(noteOnly.published?.version, 1);
  assert.equal(noteOnly.expiresAt, published.expiresAt);
  await page
    .getByLabel('Objetivo para compartilhar', { exact: true })
    .fill('Quero apresentar uma ideia com clareza e responder dúvidas da equipe durante uma reunião.');
  await action(page, `${own}/${id}`, 'PUT', 'Salvar e conferir resumo');
  await publish(id);
  assert.equal((await requestView(id)).published?.version, 2);
  await page.goto(`${base}/app/proposals/${sent[0].id}`);
  await expect(page.getByRole('button', { name: 'Selecionar por até 15 minutos', exact: true })).toHaveCount(
    0,
  );
  await expect(page.locator('main')).toContainText('Precisa de revisão');
  for (const [index, target] of mentorPages.entries())
    sent[index] = await prepareProposal(target, index, true);
  assert.equal(sent[0].version, 2);
  const versions = (await call(client, `${proposals}/${sent[0].id}/versions`)).json().versions;
  assert.deepEqual(
    versions.map((value: { document: { priceCents: number } }) => value.document.priceCents),
    [18050, 17550],
  );

  step = 'confirmação vinculada à versão atual da proposta';
  await page.goto(`${base}/app/proposals/${sent[0].id}`);
  await page.getByLabel('Conferi o escopo, o preço e a validade desta versão').check();
  sent[0] = await prepareProposal(mentorPages[0], 0, true);
  await page.getByRole('button', { name: 'Atualizar condições e conversa', exact: true }).click();
  await expect(page.locator('main')).toContainText(`Versão ${sent[0].version} · Resumo respondido`);
  await expect(page.getByLabel('Conferi o escopo, o preço e a validade desta versão')).not.toBeChecked();
  await expect(
    page.getByRole('button', { name: 'Selecionar por até 15 minutos', exact: true }),
  ).toBeDisabled();

  step = 'seleção concorrente por duas abas';
  const otherTab = await page.context().newPage();
  otherTab.on('pageerror', (cause) => errors.push(redact(cause.message)));
  await Promise.all([
    page.goto(`${base}/app/proposals/${sent[0].id}`),
    otherTab.goto(`${base}/app/proposals/${sent[1].id}`),
  ]);
  for (const target of [page, otherTab])
    await target.getByLabel('Conferi o escopo, o preço e a validade desta versão').check();
  const responses = [page, otherTab].map((target) =>
    target.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `${own}/${id}/select` && response.request().method() === 'POST',
    ),
  );
  await Promise.all(
    [page, otherTab].map((target) =>
      target.getByRole('button', { name: 'Selecionar por até 15 minutos', exact: true }).click(),
    ),
  );
  assert.deepEqual((await Promise.all(responses)).map((response) => response.status()).sort(), [200, 409]);
  const selected = await requestView(id);
  assert.equal(selected.selection?.status, 'reserved');
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS n FROM marketplace_selections WHERE request_id=$1 AND status='reserved'",
        [id],
      )
    ).rows[0].n,
    1,
  );
  await otherTab.close();
  await page.goto(`${base}/app/requests/${id}`);
  await expect(
    page.getByRole('heading', { name: 'Seleção temporária registrada', exact: true }),
  ).toBeVisible();
  await action(page, `${own}/${id}/release-selection`, 'POST', 'Liberar seleção');
  await expect(page.getByRole('heading', { name: 'Seleção liberada', exact: true })).toBeVisible();

  step = 'expiração observada sem modificar prazo imutável';
  const expiredId = randomUUID();
  await db.query(
    `INSERT INTO marketplace_selections(id,org_id,request_id,client_id,mentor_id,proposal_id,proposal_version,request_version,client_key,fingerprint,created_at,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,2,$8,$9,now()-interval '15 minutes',now()-interval '1 minute')`,
    [
      expiredId,
      org.orgId,
      id,
      client.userId,
      mentors[0].userId,
      sent[0].id,
      sent[0].version,
      randomUUID(),
      'f'.repeat(64),
    ],
  );
  await db.query(
    "UPDATE marketplace_requests SET status='selection_reserved',revision=revision+1 WHERE id=$1",
    [id],
  );
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Seleção expirada', exact: true })).toBeVisible();
  await page.goto(`${base}/app/proposals/${sent[0].id}`);
  await page.getByLabel('Conferi o escopo, o preço e a validade desta versão').check();
  await action(page, `${own}/${id}/select`, 'POST', 'Selecionar por até 15 minutos');
  await expect(
    page.getByRole('heading', { name: 'Seleção temporária registrada', exact: true }),
  ).toBeVisible();
  assert.equal(
    (await db.query('SELECT status FROM marketplace_selections WHERE id=$1', [expiredId])).rows[0].status,
    'expired',
  );

  step = 'conversa contextual e denúncia restrita';
  const message = '<b>Texto simples</b>: podemos esclarecer o objetivo antes da aula?';
  await page.getByLabel('Sua mensagem', { exact: true }).fill(message);
  await action(page, `${proposals}/${sent[0].id}/messages`, 'POST', 'Enviar mensagem', 201);
  await expect(page.getByText(message, { exact: true })).toBeVisible();
  await page.getByLabel('Sua mensagem', { exact: true }).fill(message);
  await action(page, `${proposals}/${sent[0].id}/messages`, 'POST', 'Enviar mensagem', 201);
  await expect(page.getByText(message, { exact: true })).toHaveCount(2);
  assert.equal(
    (
      await db.query(
        'SELECT count(*)::int AS n FROM marketplace_messages WHERE proposal_id=$1 AND sender_id=$2',
        [sent[0].id, client.userId],
      )
    ).rows[0].n,
    2,
  );
  await expect(page.locator('.conversation-message b')).toHaveCount(0);
  await mentorPages[0].reload();
  await expect(mentorPages[0].getByText(message, { exact: true })).toHaveCount(2);
  await expect(mentorPages[0].locator('.conversation-messages')).not.toContainText(privateName);
  await mentorPages[0]
    .getByLabel('Sua mensagem', { exact: true })
    .fill('Resposta sintética para avaliar a moderação contextual.');
  await action(mentorPages[0], `${proposals}/${sent[0].id}/messages`, 'POST', 'Enviar mensagem', 201);
  await page.getByRole('button', { name: 'Atualizar condições e conversa', exact: true }).click();
  await expect(
    page.getByText('Resposta sintética para avaliar a moderação contextual.', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Denunciar mensagem', exact: true }).click();
  await page.getByLabel('Categoria da denúncia', { exact: true }).selectOption('other');
  await page
    .getByLabel('Motivo da denúncia', { exact: true })
    .fill('Descrição sintética para revisão operacional deste contexto.');
  const report = (
    await (await action(page, `${proposals}/${sent[0].id}/reports`, 'POST', 'Enviar denúncia', 201)).json()
  ).report;
  await expect(
    page.getByText('Denúncia enviada para análise. Ela não é mostrada à outra pessoa.', { exact: true }),
  ).toBeVisible();
  const officeBase = `http://${central.host}:${port}`;
  await office.goto(`${officeBase}/backoffice/marketplace/reports`);
  await office.getByRole('link', { name: 'Revisar denúncia', exact: true }).click();
  await expect(
    office.getByRole('heading', { name: 'Contexto autorizado da denúncia', exact: true }),
  ).toBeVisible();
  await expect(office.locator('main')).not.toContainText(privateNote);
  await office
    .getByLabel('Motivo da decisão', { exact: true })
    .fill('Decisão sintética limitada à mensagem denunciada.');
  await office.getByLabel('Ocultar somente a mensagem denunciada', { exact: true }).check();
  await action(
    office,
    `/api/backoffice/marketplace/reports/${report.id}/decisions`,
    'POST',
    'Resolver denúncia',
  );
  await expect(office.getByRole('heading', { name: 'Decisão registrada', exact: true })).toBeVisible();
  await expect(
    office.getByRole('heading', { name: 'Contexto autorizado da denúncia', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Atualizar condições e conversa', exact: true }).click();
  await expect(page.getByText('Mensagem ocultada pela operação.', { exact: true })).toBeVisible();

  step = 'bloqueio bilateral, seleção liberada e outro mentor preservado';
  await page.getByRole('button', { name: 'Bloquear esta pessoa', exact: true }).click();
  await action(page, `${proposals}/${sent[0].id}/block`, 'POST', 'Confirmar bloqueio');
  await expect(page.getByRole('button', { name: 'Desbloquear esta pessoa', exact: true })).toBeVisible();
  await expect(page.getByLabel('Sua mensagem', { exact: true })).toHaveCount(0);
  assert.equal((await requestView(id)).selection?.status, 'released');
  await mentorPages[0].reload();
  await expect(mentorPages[0].getByLabel('Sua mensagem', { exact: true })).toHaveCount(0);
  const capabilities = (await call(mentors[0], '/api/marketplace/capabilities')).json();
  assert.equal(capabilities.capabilities.contractServices, false);
  assert.equal(capabilities.capabilities.accessClientMaterials, false);
  assert.deepEqual(capabilities.services, { private_lesson: false, human_review: true, development_mentoring: false });
  assert.equal(
    (
      await db.query('SELECT count(*)::int AS n FROM wallets WHERE user_id=ANY($1::uuid[])', [
        mentors.map((user) => user.userId),
      ])
    ).rows[0].n,
    0,
  );
  await expect(
    mentorPages[0].getByRole('button', { name: 'Desbloquear esta pessoa', exact: true }),
  ).toHaveCount(0);
  await mentorPages[1].reload();
  await expect(mentorPages[1].getByLabel('Sua mensagem', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Desbloquear esta pessoa', exact: true }).click();
  await action(page, `${proposals}/${sent[0].id}/unblock`, 'POST', 'Confirmar desbloqueio');
  await expect(page.getByLabel('Sua mensagem', { exact: true })).toBeVisible();

  step = 'móvel, teclado e encerramento com histórico';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/app/requests/${id}/proposals`);
  await expect(page.locator('.proposal-card')).toHaveCount(2);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await mkdir(resolve('.data'), { recursive: true });
  await page.screenshot({ path: resolve('.data/av08-proposals-mobile.png'), fullPage: true });
  await page.goto(`${base}/app/requests/${id}`);
  await page.getByLabel('Título do pedido', { exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Objetivo para compartilhar', { exact: true })).toBeFocused();
  await action(page, `${own}/${id}/pause`, 'POST', 'Pausar pedido');
  await expect(page.getByRole('button', { name: 'Retomar pedido', exact: true })).toBeVisible();
  await action(page, `${own}/${id}/resume`, 'POST', 'Retomar pedido');
  await expect(page.getByRole('button', { name: 'Pausar pedido', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Encerrar pedido', exact: true }).click();
  await action(page, `${own}/${id}/cancel`, 'POST', 'Confirmar encerramento');
  await expect(page.getByLabel('Título do pedido', { exact: true })).toBeDisabled();
  await mentorPages[0].goto(`${base}/mentor/proposals`);
  await mentorPages[0].getByRole('link', { name: 'Ver condições e conversar', exact: true }).click();
  await expect(mentorPages[0].getByRole('heading', { name: 'Proposta privada', exact: true })).toBeVisible();
  await expect(mentorPages[0].getByText(message, { exact: true })).toHaveCount(2);
  await expect(mentorPages[0].getByLabel('Sua mensagem', { exact: true })).toHaveCount(0);
  assert.deepEqual(
    (
      await db.query(
        'SELECT (SELECT count(*)::int FROM wallet_entries) AS wallet, (SELECT count(*)::int FROM commerce_orders) AS orders',
      )
    ).rows[0],
    financialBefore,
  );
  step = 'desbloqueio independente após expurgo da negociação';
  const oldRequestId = randomUUID(),
    oldProposalId = randomUUID();
  await db.transaction(async (sql) => {
    await sql.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [
      org.orgId,
      pendingMentor.userId,
    ]);
    await sql.query(
      `INSERT INTO marketplace_requests(id,org_id,client_id,service_type,status,draft,published_version,expires_at,client_key,fingerprint,created_at)
      VALUES($1,$2,$3,'private_lesson','expired',$4,1,clock_timestamp()-interval '359 days',$5,$6,clock_timestamp()-interval '366 days')`,
      [oldRequestId, org.orgId, client.userId, published.draft, randomUUID(), 'a'.repeat(64)],
    );
    await sql.query(
      `INSERT INTO marketplace_request_versions(org_id,request_id,client_id,version,source_draft_revision,summary,publication_days)
      VALUES($1,$2,$3,1,1,$4,7)`,
      [org.orgId, oldRequestId, client.userId, published.published!.summary],
    );
    await sql.query(
      `INSERT INTO marketplace_proposals(id,org_id,request_id,client_id,mentor_id,current_version,client_key,fingerprint)
      VALUES($1,$2,$3,$4,$5,1,$6,$7)`,
      [
        oldProposalId,
        org.orgId,
        oldRequestId,
        client.userId,
        pendingMentor.userId,
        randomUUID(),
        'b'.repeat(64),
      ],
    );
    await sql.query(
      `INSERT INTO marketplace_proposal_versions(org_id,proposal_id,request_id,client_id,mentor_id,version,request_version,document,valid_until)
      VALUES($1,$2,$3,$4,$5,1,1,$6,clock_timestamp()-interval '359 days')`,
      [org.orgId, oldProposalId, oldRequestId, client.userId, pendingMentor.userId, sent[0].document],
    );
    for (const [blocker, blocked] of [
      [client.userId, pendingMentor.userId],
      [pendingMentor.userId, client.userId],
    ]) {
      await sql.query(
        'INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active) VALUES($1,$2,$3,true)',
        [org.orgId, blocker, blocked],
      );
    }
  });
  await call(client, `${proposals}/${oldProposalId}`, 'GET', undefined, 404);
  const retention = await privacyPlan(db, fixture.storage, {});
  await applyPrivacy(db, fixture.storage, {}, retention.fingerprint);
  assert.equal(
    (await db.query('SELECT count(*)::int AS n FROM marketplace_proposals WHERE id=$1', [oldProposalId]))
      .rows[0].n,
    0,
  );
  assert.equal(
    (await db.query('SELECT count(*)::int AS n FROM marketplace_proposals WHERE id=$1', [sent[0].id])).rows[0]
      .n,
    1,
  );
  const ownBlocks = (await call(client, '/api/marketplace/me/blocks')).json<OwnBlocksPage>();
  assert.equal(ownBlocks.blocks.length, 1);
  assert.ok(!JSON.stringify(ownBlocks).includes(pendingMentor.userId));
  assert.ok(!JSON.stringify(ownBlocks).includes(client.userId));
  const blockId = ownBlocks.blocks[0].blockId;
  assert.deepEqual(
    Object.keys(ownBlocks.blocks[0]).sort(),
    ['blockId', 'createdAt', 'peerLabel', 'revision', 'updatedAt'].sort(),
  );
  await page.getByRole('link', { name: 'Pessoas bloqueadas', exact: true }).click();
  await expect(page).toHaveURL(`${base}/app/blocked-people`);
  await expect(page.getByRole('heading', { name: 'Pessoas bloqueadas', exact: true })).toBeVisible();
  await expect(page.locator('.blocked-person-card')).toHaveCount(1);
  await expect(page.locator('.blocked-person-card')).toContainText('Pessoa bloqueada');
  await expect(page.locator('.blocked-person-card')).not.toContainText(pendingMentor.email);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  const staleBlocks = await page.context().newPage();
  staleBlocks.on('pageerror', (cause) => errors.push(redact(cause.message)));
  await staleBlocks.goto(`${base}/app/blocked-people`);
  await staleBlocks.getByRole('button', { name: 'Desbloquear pessoa', exact: true }).click();
  await page.getByRole('button', { name: 'Desbloquear pessoa', exact: true }).click();
  await action(page, `/api/marketplace/me/blocks/${blockId}/unblock`, 'POST', 'Confirmar desbloqueio');
  await expect(
    page.getByText(
      'Seu bloqueio foi removido. Novas interações continuam sujeitas às condições do marketplace.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.locator('.blocked-person-card')).toHaveCount(0);
  assert.deepEqual(
    (
      await db.query(
        'SELECT blocker_id,active FROM marketplace_blocks WHERE org_id=$1 AND (blocker_id=$2 AND blocked_id=$3 OR blocker_id=$3 AND blocked_id=$2) ORDER BY blocker_id',
        [org.orgId, client.userId, pendingMentor.userId],
      )
    ).rows,
    [
      { blocker_id: client.userId, active: false },
      { blocker_id: pendingMentor.userId, active: true },
    ].sort((a, b) => a.blocker_id.localeCompare(b.blocker_id)),
  );
  await action(staleBlocks, `/api/marketplace/me/blocks/${blockId}/unblock`, 'POST', 'Confirmar desbloqueio');
  await expect(staleBlocks.locator('.blocked-person-card')).toHaveCount(0);
  assert.equal(
    (
      await db.query(
        'SELECT revision FROM marketplace_blocks WHERE org_id=$1 AND blocker_id=$2 AND blocked_id=$3',
        [org.orgId, client.userId, pendingMentor.userId],
      )
    ).rows[0].revision,
    2,
  );
  await staleBlocks.close();
  const pendingPage = await newPage();
  await login(pendingPage, pendingMentor, '/mentor');
  await pendingPage.getByRole('link', { name: 'Pessoas bloqueadas', exact: true }).click();
  await expect(pendingPage).toHaveURL(`${base}/mentor/blocked-people`);
  await expect(pendingPage.locator('.blocked-person-card')).toHaveCount(1);
  await expect(pendingPage.locator('.blocked-person-card')).not.toContainText(privateName);
  const mentorBlocks = (await call(pendingMentor, '/api/marketplace/me/blocks')).json<OwnBlocksPage>();
  assert.equal(mentorBlocks.blocks.length, 1);
  assert.ok(!JSON.stringify(mentorBlocks).includes(client.userId));
  assert.ok(!JSON.stringify(mentorBlocks).includes(pendingMentor.userId));
  const mentorBlockId = mentorBlocks.blocks[0].blockId;
  assert.notEqual(mentorBlockId, blockId);
  await pendingPage.getByRole('button', { name: 'Desbloquear pessoa', exact: true }).click();
  await action(
    pendingPage,
    `/api/marketplace/me/blocks/${mentorBlockId}/unblock`,
    'POST',
    'Confirmar desbloqueio',
  );
  await expect(pendingPage.locator('.blocked-person-card')).toHaveCount(0);
  assert.equal(
    (
      await db.query(
        'SELECT count(*)::int AS n FROM marketplace_blocks WHERE org_id=$1 AND active AND blocker_id=ANY($2::uuid[]) AND blocked_id=ANY($2::uuid[])',
        [org.orgId, [client.userId, pendingMentor.userId]],
      )
    ).rows[0].n,
    0,
  );
  await page.goto(`${base}/app/blocked-people?page=2`);
  await expect(page.getByRole('button', { name: 'Página anterior', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Página anterior', exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('page')).toBe('1');
  assert.deepEqual(errors, []);
  await writeFile(
    artifact,
    JSON.stringify(
      {
        ok: true,
        phase: 'AV08',
        recordedAt: new Date().toISOString(),
        head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        syntheticOnly: true,
        pageErrors: errors,
        screenshots: ['av08-proposals-mobile.png'],
        checks: [
          'private_draft_resume',
          'explicit_public_summary',
          'owner_and_realm_isolation',
          'two_private_proposals',
          'preview_without_write',
          'private_note_noop',
          'request_revision_and_proposal_versions',
          'two_tab_exclusive_selection',
          'selection_release_and_expiration',
          'contextual_plaintext_conversation',
          'identical_messages_after_ack',
          'selection_confirmation_bound_to_version',
          'restricted_report_moderation',
          'bilateral_person_block',
          'no_financial_or_material_access',
          'mobile_keyboard',
          'closed_request_private_history',
          'own_blocks_after_context_retention',
          'opaque_block_handles_without_person_identity',
          'unblock_replay_and_opposite_block_preserved',
          'empty_block_page_previous_navigation',
        ],
      },
      null,
      2,
    ),
  );
  process.stdout.write('AV08 Chromium: pedidos, propostas, seleção, conversa e moderação passaram.\n');
} catch (error) {
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(
    artifact,
    JSON.stringify(
      {
        ok: false,
        step,
        error: redact(String(error)),
        pageErrors: errors,
        page: clientPage
          ? {
              path: new URL(clientPage.url()).pathname,
              headings: await clientPage
                .locator('h1,h2,[role=alert]')
                .allTextContents()
                .catch(() => []),
            }
          : null,
      },
      null,
      2,
    ),
  );
  process.exitCode = 1;
  process.stderr.write(`AV08 Chromium falhou em ${step}: ${redact(String(error))}\n`);
} finally {
  await browser?.close();
  await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
}
