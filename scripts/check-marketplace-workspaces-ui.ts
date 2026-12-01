import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import type { HTTPMethods } from 'fastify';
import type { CheckoutPreview, CheckoutSource, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { MarketplaceOrderConversationReport, MarketplaceOrderConversationPage } from '../server/marketplace-order-conversation-contract.js';
import type { MaterialCommandResult, MaterialPreview, MarketplaceMaterialsView } from '../server/marketplace-material-contract.js';
import type { HumanReviewCommandResult, HumanReviewView } from '../server/marketplace-human-review-contract.js';
import type { MarketplaceProposal, ProposalPreview } from '../server/marketplace-proposals.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import { newOfferDraft } from '../server/mentor-offer-schema.js';
import type { OfferPreview, OwnOffer } from '../server/mentor-offers.js';
import type { MentorProfileView, ProfessionalProfile } from '../server/mentor-profiles.js';
import { createPasswordFixture, passwordHeaders, testPassword, type PasswordUser } from '../tests/password-identity-fixture.js';

const port = 3032, host = 'av03-matraca.localhost', backoffice = 'av03-backoffice.localhost';
const origin = 'http://' + host + ':' + port;
const centralOrigin = 'http://' + backoffice + ':' + port;
const orders = '/api/marketplace/me/orders';
const artifact = resolve('.data/av14-marketplace-workspaces-results.json');
const reportQueue = '/backoffice/marketplace/order-reports';
const redact = (value: string) => value.replaceAll(testPassword, '[REDACTED]').replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
const orderPath = (order: MarketplaceOrder) => '/api/marketplace/orders/' + order.id;
const conversation = (order: MarketplaceOrder) => orderPath(order) + '/conversation';
const previousPort = process.env.APP_PUBLIC_PORT;
const checks: string[] = [];
const pageErrors: string[] = [];
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined;
let browser: Browser | undefined;
let step = 'Preparar ambiente sintético';

try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({ host });
  const { app, db, org, storage, root } = fixture;
  const central = await fixture.tenant('backoffice', backoffice);
  const customer = await fixture.seedUser({ password: testPassword });
  const mentor = await fixture.seedUser({ roles: ['mentor'], password: testPassword });
  const competitor = await fixture.seedUser({ roles: ['mentor'] });
  const operator = await fixture.seedUser({ org: central, roles: ['operator'], password: testPassword });
  const sessions = new Map<string, string>();
  for (const user of [customer, mentor, competitor, operator]) sessions.set(user.userId, await fixture.seedSession(user));

  async function call(user: PasswordUser, url: string, method: HTTPMethods = 'GET', payload?: object, status = 200) {
    const response = await app.inject({ method, url, headers: passwordHeaders(user, sessions.get(user.userId)), payload });
    if (response.statusCode !== status) assert.equal(response.statusCode, status, method + ' ' + url + ' ' + redact(response.body));
    return response;
  }
  async function approve(user: PasswordUser, displayName: string) {
    const draft: ProfessionalProfile = {
      displayName, bio: 'Apoio pessoas a praticar apresentações e clareza de um jeito observável.',
      specialties: ['Apresentações'], languages: ['Português'], formats: ['online'],
      declaredExperience: 'Perfil sintético para roteiro local.', serviceCapabilities: ['human_review'],
    };
    const path = '/api/marketplace/me/mentor-profile';
    await db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [org.orgId, user.userId]);
    const initial = (await call(user, path, 'PUT', {
      expectedRevision: 0, draft, avatarAssetId: null, proofAssetIds: [],
    })).json<MentorProfileView>();
    const submitted = (await call(user, path + '/submit', 'POST', {
      expectedRevision: initial.profile.revision, expectedApplicationRevision: initial.application.revision,
    })).json<MentorProfileView>();
    await call(operator, '/api/backoffice/marketplace/mentor-profiles/' + user.userId + '/decisions', 'POST', {
      expectedRevision: submitted.profile.revision, expectedApplicationRevision: submitted.application.revision,
      action: 'approve', reason: 'Aprovação sintética para roteiro AV14.',
    });
  }
  await approve(mentor, 'Mentor de avaliação AV14');
  await approve(competitor, 'Outro mentor de avaliação AV14');

  const recordingId = randomUUID();
  const file = join(root, 'pratica-av14.wav');
  execFileSync(ffmpeg.path, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '30', file]);
  const media = await readFile(file), objectKey = 'recordings/' + recordingId;
  await storage.put(objectKey, Readable.from(media));
  await db.query("INSERT INTO recordings(id,org_id,student_id,object_key,filename,mime_type,byte_length,duration_us,has_audio,has_video,container,probe,objective,purpose,scenario,maximum_seconds,source) VALUES($1,$2,$3,$4,'Prática AV14.wav','audio/wav',$5,30000000,true,false,'wav','{}','Praticar a abertura da apresentação','free','one_on_one',300,'upload')",
    [recordingId, org.orgId, customer.userId, objectKey, media.length]);

  const draft = {
    ...newOfferDraft('human_review'), title: 'Avaliação da apresentação AV14',
    description: 'Avaliação individual de uma gravação curta com pontos fortes e próximos passos práticos.',
    objectives: ['Praticar a abertura'], included: ['Devolutiva por escrito'], requiredInputs: ['Gravação curta'],
    language: 'Português', priceCents: 12500, capacity: 5,
  };
  const { offer } = (await call(mentor, '/api/marketplace/me/offers', 'POST', { clientKey: randomUUID(), draft }, 201))
    .json<{ offer: OwnOffer }>();
  const offerPath = '/api/marketplace/me/offers/' + offer.id;
  const policy = (await call(mentor, offerPath + '/preview')).json<OfferPreview>();
  await call(mentor, offerPath + '/publish', 'POST', { expectedRevision: offer.revision, policyVersion: policy.policyVersion });

  async function hire(source: CheckoutSource) {
    const preview = (await call(customer, orders + '/preview', 'POST', { source })).json<CheckoutPreview>();
    const { order } = (await call(customer, orders, 'POST', {
      source, previewFingerprint: preview.previewFingerprint, clientKey: randomUUID(), termsConfirmed: true,
    }, 201)).json<{ order: MarketplaceOrder }>();
    const paid = (await call(customer, orderPath(order) + '/simulate-payment', 'POST', { eventId: randomUUID() }))
      .json<{ order: MarketplaceOrder }>().order;
    assert.equal(paid.paymentStatus, 'approved');
    return paid;
  }
  const direct = await hire({ kind: 'offer', offerId: offer.id, offerVersion: 1 });
  const materials = orderPath(direct) + '/materials';
  const available = (await call(customer, materials)).json<MarketplaceMaterialsView>();
  const grantPreview = (await call(customer, materials + '/preview', 'POST', {
    resource: { kind: 'recording', recordingId }, expectedMaterialsRevision: available.materialsRevision,
  })).json<MaterialPreview>();
  const { materials: granted } = (await call(customer, materials + '/grants', 'POST', {
    resource: grantPreview.resource, expectedMaterialsRevision: grantPreview.materialsRevision,
    previewFingerprint: grantPreview.previewFingerprint, noticeVersion: grantPreview.noticeVersion,
    clientKey: randomUUID(), consentConfirmed: true,
  }, 201)).json<MaterialCommandResult>();
  const grant = granted.grants.find(item => item.kind === 'recording');
  assert.ok(grant);
  const grantId = grant.id;

  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({ channel: 'chromium', headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
  async function action(page: Page, path: string, method: HTTPMethods, name: string, status = 200) {
    step = method + ' ' + path + ' · ' + name;
    const [response] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === method),
      page.getByRole('button', { name, exact: true }).click(),
    ]);
    if (response.status() !== status) assert.equal(response.status(), status, step + ' ' + redact(await response.text().catch(() => '')));
    return response;
  }
  async function login(user: PasswordUser, path: string, base = origin) {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 920 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', error => pageErrors.push(redact(error.message)));
    await page.goto(base + '/login');
    await page.getByLabel('Seu e-mail', { exact: true }).fill(user.email);
    await page.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await action(page, '/api/auth/login', 'POST', 'Entrar');
    await expect(page).toHaveURL(base + path);
    return page;
  }
  const client = await login(customer, '/app/today');
  const adviser = await login(mentor, '/mentor');
  const office = await login(operator, '/backoffice', centralOrigin);
  const thread = (page: Page) => page.getByRole('region', { name: 'Conversa privada do pedido' });
  const directClientUrl = origin + '/app/services/' + direct.id;
  const directMentorUrl = origin + '/mentor/services/' + direct.id;
  const refreshThread = (page: Page) => page.getByRole('button', { name: 'Atualizar conversa do pedido', exact: true }).click();

  step = 'Conversar em um pedido por oferta e indicar uma concessão';
  await client.goto(directClientUrl);
  await adviser.goto(directMentorUrl);
  const privateText = 'Gravação de prática para a avaliação AV14.';
  await thread(client).getByRole('textbox', { name: 'Sua mensagem', exact: true }).fill(privateText);
  await thread(client).getByRole('button', { name: 'Indicar material autorizado', exact: true }).click();
  await thread(client).getByLabel('Material da mensagem', { exact: true }).selectOption(grantId);
  const first = await action(client, conversation(direct) + '/messages', 'POST', 'Enviar mensagem', 201);
  assert.equal(first.request().postDataJSON().grantId, grantId);
  await refreshThread(adviser);
  await expect(thread(adviser).getByText(privateText, { exact: true })).toBeVisible();
  const reference = thread(adviser).getByRole('link', { name: 'Consultar gravação autorizada', exact: true });
  await expect(reference).toHaveAttribute('href', '#service-grant-' + grantId);
  await expect(adviser.locator('[id="service-grant-' + grantId + '"]')).toBeVisible();
  await expect(thread(adviser)).toContainText('1 mensagem não lida.');
  await action(adviser, conversation(direct) + '/read', 'POST', 'Marcar conversa como lida');
  await expect(thread(adviser).getByRole('button', { name: 'Marcar conversa como lida', exact: true })).toHaveCount(0);
  await call(competitor, conversation(direct), 'GET', undefined, 404);
  checks.push('direct_order_conversation_thread_read_and_exact_grant_reference');

  step = 'Abrir conversa pelo aviso privado e analisar uma denúncia';
  const subject = 'Mensagem AV14 que será analisada pela operação.';
  await thread(adviser).getByRole('textbox', { name: 'Sua mensagem', exact: true }).fill(subject);
  await action(adviser, conversation(direct) + '/messages', 'POST', 'Enviar mensagem', 201);
  await client.goto(origin + '/app/notifications');
  const notification = client.getByRole('listitem').filter({ hasText: 'Você recebeu uma mensagem no pedido' });
  await expect(notification.getByRole('link', { name: 'Abrir pedido', exact: true })).toHaveAttribute(
    'href', '/app/services/' + direct.id + '#order-conversation',
  );
  await expect(notification).not.toContainText(subject);
  await notification.getByRole('link', { name: 'Abrir pedido', exact: true }).click();
  await expect(thread(client)).toBeFocused();
  const target = thread(client).getByRole('listitem').filter({ hasText: subject });
  await target.getByRole('button', { name: 'Denunciar mensagem', exact: true }).click();
  await thread(client).getByLabel('Categoria da denúncia', { exact: true }).selectOption('privacy');
  await thread(client).getByRole('textbox', { name: 'Motivo da denúncia', exact: true }).fill('Motivo sintético de privacidade.');
  const sent = await action(client, conversation(direct) + '/reports', 'POST', 'Enviar denúncia', 201);
  const { report } = await sent.json() as { report: MarketplaceOrderConversationReport };
  await expect(thread(client)).toContainText('Denúncia enviada para análise.');
  await thread(client).getByRole('button', { name: 'Minhas denúncias nesta conversa', exact: true }).click();
  await expect(thread(client).getByText(/Privacidade · Em análise/u)).toBeVisible();
  await office.goto(centralOrigin + reportQueue);
  await expect(office.getByRole('heading', { name: 'Denúncias de pedidos', exact: true })).toBeVisible();
  await office.getByRole('link', { name: 'Revisar denúncia', exact: true }).click();
  await expect(office).toHaveURL(centralOrigin + reportQueue + '/' + report.id);
  await expect(office.getByText(subject, { exact: true })).toBeVisible();
  await expect(office.getByText(privateText, { exact: true })).toHaveCount(0);
  await office.getByLabel('Motivo da decisão', { exact: true }).fill('Análise sintética para validar ocultação direcionada.');
  await office.getByLabel('Ocultar somente a mensagem denunciada', { exact: true }).check();
  await action(office, '/api' + reportQueue + '/' + report.id + '/decisions', 'POST', 'Resolver denúncia');
  await expect(office.getByRole('heading', { name: 'Decisão registrada' })).toBeVisible();
  await expect(office.getByText(subject, { exact: true })).toHaveCount(0);
  await refreshThread(client);
  await expect(thread(client)).toContainText('Mensagem ocultada pela operação.');
  await expect(thread(client)).toContainText(privateText);
  checks.push('notification_focus_and_moderation_reveal_only_the_open_case');

  step = 'Entregar avaliação e localizar a ação pendente na fila e na página Hoje';
  const reviewPath = orderPath(direct) + '/human-review';
  let review = (await call(mentor, reviewPath + '/start', 'POST', {
    expectedRevision: 0, clientKey: randomUUID(), grantId,
  }, 201)).json<HumanReviewCommandResult>().review;
  const delivered = 'A abertura está clara e pode ganhar uma pausa antes da ideia principal.';
  const draftReview = {
    summary: delivered, strengths: ['A ideia principal está bem delimitada.'],
    practicePlan: ['Gravar outra abertura com uma pausa curta.'],
    observations: review.context!.criteria.map(criterion => ({
      criterionId: criterion.id, level: criterion.observable ? 3 : null,
      rationale: 'Leitura sintética para exercitar a apresentação autorizada.',
      recommendation: 'Experimente enunciar um exemplo depois da primeira pausa.',
      evidence: criterion.observable ? [{ startUs: 1_000_000, endUs: 2_000_000, label: 'Trecho de abertura' }] : [],
    })),
  };
  review = (await call(mentor, reviewPath + '/draft', 'PUT', {
    expectedRevision: review.revision, clientKey: randomUUID(), document: draftReview,
  })).json<HumanReviewCommandResult>().review;
  await call(mentor, reviewPath + '/submit', 'POST', { expectedRevision: review.revision, clientKey: randomUUID() }, 201);
  await client.goto(origin + '/app/services');
  const filters = client.getByRole('group', { name: 'Filtros de pedidos' });
  await filters.getByRole('combobox').first().selectOption('action');
  await expect(client).toHaveURL(/focus=action/u);
  await expect(client.getByRole('link', { name: draft.title, exact: true })).toBeVisible();
  await client.goto(origin + '/app/today');
  await expect(client.getByRole('link', { name: 'Acompanhar pedido', exact: true })).toHaveAttribute('href', '/app/services/' + direct.id);
  await client.getByRole('link', { name: 'Acompanhar pedido', exact: true }).click();
  await expect(client.getByText(delivered, { exact: true })).toBeVisible();
  checks.push('pending_delivery_surfaces_in_order_filter_and_today');

  step = 'Revogar o material após entrega e aceitar a versão assinada';
  const clarify = client.getByRole('button', { name: 'Pedir esclarecimento ou ajuste', exact: true });
  await expect(clarify).toBeVisible();
  let releaseReview: () => void = () => {};
  const pauseReview = new Promise<void>(resolve => { releaseReview = resolve; });
  await client.route(origin + reviewPath, async route => {
    if (route.request().method() === 'GET') await pauseReview;
    await route.continue();
  });
  try {
    await client.getByRole('button', { name: 'Revogar acesso à gravação', exact: true }).click();
    await action(client, materials + '/' + grantId + '/revoke', 'POST', 'Confirmar revogação da gravação');
    await expect(clarify).toHaveCount(0);
    await expect(client.getByText(delivered, { exact: true })).toBeVisible();
    await expect(client.getByRole('button', { name: 'Aceitar avaliação humana', exact: true })).toBeEnabled();
  } finally {
    releaseReview();
    await client.unroute(origin + reviewPath);
  }
  await refreshThread(client);
  await expect(thread(client)).toContainText('Material mencionado indisponível.');
  await expect(thread(client).getByRole('link', { name: 'Consultar gravação autorizada', exact: true })).toHaveCount(0);
  await client.getByRole('button', { name: 'Aceitar avaliação humana', exact: true }).click();
  await action(client, reviewPath + '/accept', 'POST', 'Confirmar aceite da avaliação');
  const accepted = (await call(customer, reviewPath)).json<HumanReviewView>();
  assert.equal(accepted.state, 'completed');
  assert.equal(accepted.latest?.document.summary, delivered);
  checks.push('post_delivery_revocation_updates_immediately_retains_version_acceptance_and_message');

  step = 'Bloquear novas mensagens e manter o histórico autorizado';
  await thread(client).getByRole('button', { name: 'Bloquear esta pessoa', exact: true }).click();
  await action(client, conversation(direct) + '/block', 'PUT', 'Confirmar bloqueio');
  await expect(thread(client)).toContainText('Seu bloqueio está ativo.');
  await expect(thread(client)).toContainText(privateText);
  await refreshThread(adviser);
  await expect(thread(adviser).getByRole('textbox', { name: 'Sua mensagem' })).toHaveCount(0);
  await thread(client).getByRole('button', { name: 'Desbloquear esta pessoa', exact: true }).click();
  await action(client, conversation(direct) + '/block', 'PUT', 'Confirmar desbloqueio');
  await expect(thread(client).getByRole('textbox', { name: 'Sua mensagem' })).toBeEnabled();
  checks.push('bilateral_message_admission_follows_current_pair_block');

  step = 'Contratar uma proposta e paginar apenas seu histórico autorizado';
  const requests = '/api/marketplace/me/requests';
  const request = (await call(customer, requests, 'POST', { clientKey: randomUUID(), draft: {
    ...newRequestDraft('human_review'), title: 'Pedido pelas propostas AV14',
    objective: 'Quero praticar uma apresentação concisa e receber devolutiva sobre o começo.',
    format: 'online', language: 'Português',
  } }, 201)).json<OwnRequest>();
  const published = (await call(customer, requests + '/' + request.id + '/publish', 'POST', {
    expectedRevision: request.revision, previewConfirmed: true,
  })).json<OwnRequest>();
  const proposals = '/api/marketplace/requests/' + request.id + '/proposals';
  async function propose(user: PasswordUser) {
    const input = { expectedRequestVersion: published.published!.version, draft, validForHours: 12 };
    const preview = (await call(user, proposals + '/preview', 'POST', input)).json<ProposalPreview>();
    return (await call(user, proposals, 'POST', { ...input, clientKey: randomUUID(), policyVersion: preview.policyVersion }, 201))
      .json<{ proposal: MarketplaceProposal }>().proposal;
  }
  const chosen = await propose(mentor);
  const excluded = await propose(competitor);
  const inherited = 'Mensagem da proposta escolhida antes da contratação.';
  const other = 'Mensagem reservada da proposta concorrente.';
  for (const [author, proposal, message] of [[mentor, chosen, inherited], [competitor, excluded, other]] as const) {
    await call(author, '/api/marketplace/proposals/' + proposal.id + '/messages', 'POST', {
      expectedProposalVersion: proposal.version, body: message, clientKey: randomUUID(),
    }, 201);
  }
  const held = (await call(customer, requests + '/' + request.id + '/select', 'POST', {
    clientKey: randomUUID(), expectedRequestRevision: published.revision, proposalId: chosen.id,
    expectedProposalRevision: chosen.revision, proposalVersion: chosen.version,
  })).json<{ selection: { id: string }; requestRevision: number }>();
  const selected = await hire({ kind: 'selection', requestId: request.id, selectionId: held.selection.id,
    proposalId: chosen.id, proposalVersion: chosen.version, requestRevision: held.requestRevision });
  await client.goto(origin + '/app/services/' + selected.id);
  await expect(thread(client)).toContainText(inherited);
  await expect(thread(client)).toContainText('Histórico da proposta contratada');
  await expect(thread(client)).not.toContainText(other);
  await thread(client).getByRole('textbox', { name: 'Sua mensagem' }).fill('Mensagem depois da contratação por proposta.');
  await action(client, conversation(selected) + '/messages', 'POST', 'Enviar mensagem', 201);
  for (let revision = 1; revision < 20; revision++) {
    await call(revision % 2 ? mentor : customer, conversation(selected) + '/messages', 'POST', {
      expectedRevision: revision, body: 'Histórico sintético de atendimento ' + revision, clientKey: randomUUID(),
    }, 201);
  }
  await client.setViewportSize({ width: 390, height: 844 });
  await refreshThread(client);
  const pages = thread(client).getByRole('navigation', { name: 'Páginas da conversa do pedido' });
  await pages.getByRole('button', { name: 'Próxima página', exact: true }).click();
  await expect(thread(client)).toContainText(inherited);
  await expect(thread(client)).not.toContainText(other);
  assert.equal((await call(customer, conversation(selected) + '?page=2&pageSize=20')).json<MarketplaceOrderConversationPage>().messages.length, 1);
  assert.ok(await client.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert.deepEqual(pageErrors, []);
  checks.push('selected_proposal_history_paginates_without_exposing_other_proposals');

  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(artifact, JSON.stringify({
    ok: true, phase: 'AV14', head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    recordedAt: new Date().toISOString(), syntheticOnly: true, checks, pageErrors,
  }, null, 2));
  process.stdout.write('AV14 Chromium: ' + checks.length + ' critérios da área de serviços passaram.\n');
} catch (cause) {
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(artifact, JSON.stringify({
    ok: false, phase: 'AV14', step, syntheticOnly: true, checks, pageErrors,
    error: redact(cause instanceof Error ? cause.stack ?? cause.message : String(cause)),
  }, null, 2));
  process.stderr.write('AV14 Chromium falhou em ' + step + '. Consulte o artefato local.\n');
  process.exitCode = 1;
} finally {
  await browser?.close();
  await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
}
