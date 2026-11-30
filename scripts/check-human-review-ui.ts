import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import type { HTTPMethods } from 'fastify';
import { newOfferDraft } from '../server/mentor-offer-schema.js';
import type { OwnOffer, OfferPreview } from '../server/mentor-offers.js';
import type { MentorProfileView, ProfessionalProfile } from '../server/mentor-profiles.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import type { MarketplaceProposal, ProposalPreview } from '../server/marketplace-proposals.js';
import type { MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type {
  MaterialPreview,
  MarketplaceMaterialsView,
  MaterialCommandResult,
} from '../server/marketplace-material-contract.js';
import type { HumanReviewView, HumanReviewDelivery } from '../server/marketplace-human-review-contract.js';
import { adjustCredits, getWallet } from '../server/wallet.js';
import {
  createPasswordFixture,
  passwordHeaders,
  testPassword,
  type PasswordUser,
} from '../tests/password-identity-fixture.js';

const port = 3029,
  base = `http://av03-matraca.localhost:${port}`,
  own = '/api/marketplace/me/orders';
const artifact = resolve('.data/av11-human-review-results.json'),
  previousPort = process.env.APP_PUBLIC_PORT;
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined, browser: Browser | undefined;
let step = 'preparação';
const errors: string[] = [],
  checks: string[] = [];
const responses: { actor: string; path: string; status: number }[] = [];
const redact = (value: string) =>
  value.replaceAll(testPassword, '[REDACTED]').replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({ host: 'av03-matraca.localhost' });
  const { app, db, org } = fixture;
  const central = await fixture.tenant('backoffice', 'av03-backoffice.localhost');
  const client = await fixture.seedUser({ password: testPassword }),
    mentor = await fixture.seedUser({ roles: ['mentor'], password: testPassword }),
    outsider = await fixture.seedUser({ roles: ['mentor'], password: testPassword });
  const operator = await fixture.seedUser({ org: central, roles: ['operator'], password: testPassword });
  const sessions = new Map<string, string>();
  for (const user of [client, mentor, outsider, operator])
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
  await db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [org.orgId, mentor.userId]);
  const professional: ProfessionalProfile = {
    displayName: 'Mentor público AV11',
    bio: 'Ajudo pessoas a construir falas claras, com observação e prática consistente.',
    specialties: ['Apresentações'],
    languages: ['Português'],
    declaredExperience: 'Experiência sintética.',
    formats: ['online'],
    serviceCapabilities: ['human_review'],
  };
  const profilePath = '/api/marketplace/me/mentor-profile';
  let profile = (
    await call(mentor, profilePath, 'PUT', {
      expectedRevision: 0,
      draft: professional,
      avatarAssetId: null,
      proofAssetIds: [],
    })
  ).json<MentorProfileView>();
  profile = (
    await call(mentor, `${profilePath}/submit`, 'POST', {
      expectedRevision: profile.profile.revision,
      expectedApplicationRevision: profile.application.revision,
    })
  ).json<MentorProfileView>();
  await call(operator, `/api/backoffice/marketplace/mentor-profiles/${mentor.userId}/decisions`, 'POST', {
    expectedRevision: profile.profile.revision,
    expectedApplicationRevision: profile.application.revision,
    action: 'approve',
    reason: 'Aprovação sintética AV11.',
  });
  const draft = {
    ...newOfferDraft('human_review'),
    title: 'Avaliação humana da clareza',
    description: 'Análise humana de uma fala, com critérios, trechos observados e próximo passo.',
    objectives: ['Explicar uma ideia'],
    included: ['Avaliação humana da gravação'],
    requiredInputs: ['Uma gravação de fala'],
    language: 'Português',
    priceCents: 10000,
    capacity: 3,
  };
  let offer = (
    await call(mentor, '/api/marketplace/me/offers', 'POST', { clientKey: randomUUID(), draft }, 201)
  ).json<{ offer: OwnOffer }>().offer;
  const offerPreview = (
    await call(mentor, `/api/marketplace/me/offers/${offer.id}/preview`)
  ).json<OfferPreview>();
  offer = (
    await call(mentor, `/api/marketplace/me/offers/${offer.id}/publish`, 'POST', {
      expectedRevision: offer.revision,
      policyVersion: offerPreview.policyVersion,
    })
  ).json<{ offer: OwnOffer }>().offer;
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'],
  });
  async function newPage(actor: 'cliente' | 'mentor') {
    const page = await (
      await browser!.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' })
    ).newPage();
    page.on('pageerror', (cause) => errors.push(redact(cause.message)));
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (!response.request().isNavigationRequest() && !/^\/api\/(context|auth\/session|marketplace\/offers(?:\/|$))/u.test(path)) return;
      responses.push({ actor, path: path.replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gu, ':id'), status: response.status() });
      if (responses.length > 25) responses.shift();
    });
    return page;
  }
  async function action(page: Page, path: string, method: string, label: string, status = 200) {
    step = `${method} ${path} → ${status}`;
    const waiting = page.waitForResponse(
      (r) => new URL(r.url()).pathname === path && r.request().method() === method,
    );
    await page.getByRole('button', { name: label, exact: true }).click();
    const response = await waiting;
    assert.equal(response.status(), status, step);
    return response;
  }
  async function login(page: Page, user: PasswordUser, destination: string) {
    const origin = `http://${user.host}:${port}`;
    await page.goto(`${origin}/login`);
    await page.getByLabel('Seu e-mail', { exact: true }).fill(user.email);
    await page.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await action(page, '/api/auth/login', 'POST', 'Entrar');
    await expect(page).toHaveURL(`${origin}${destination}`);
    const authenticated = await page.request.get(`${origin}/api/auth/session`);
    assert.equal(authenticated.status(), 200, 'O contexto do navegador precisa conservar a sessão após o login.');
    assert.equal((await authenticated.json()).user.id, user.userId);
  }
  const page = await newPage('cliente'),
    mentorPage = await newPage('mentor');
  await login(page, client, '/app/today');
  await login(mentorPage, mentor, '/mentor');
  const wallet = await getWallet(db, { orgId: org.orgId, userId: client.userId });
  if (wallet.balance)
    await adjustCredits(db, {
      orgId: org.orgId,
      userId: client.userId,
      delta: -wallet.balance,
      eventKey: randomUUID(),
      reason: 'Fixture sem créditos de IA',
      actorUserId: client.userId,
    });
  assert.equal((await getWallet(db, { orgId: org.orgId, userId: client.userId })).available, 0);
  const walletBefore = (await db.query('SELECT count(*)::int AS n FROM wallet_entries')).rows[0].n;
  step = 'app normal oferece avaliação humana e exige mídia antes de comprar';
  const capabilities = (await call(client, '/api/marketplace/capabilities')).json();
  assert.deepEqual(capabilities.services, {
    human_review: true,
    private_lesson: false,
    development_mentoring: false,
  });
  const offerPath = `/api/marketplace/offers/${offer.id}`;
  const loadedOffer = page.waitForResponse((response) => new URL(response.url()).pathname === offerPath);
  const documentResponse = await page.goto(`${base}/offers/${offer.id}`);
  assert.equal(documentResponse?.status(), 200, 'O navegador precisa carregar a página pública da oferta.');
  const loaded = await loadedOffer;
  assert.equal(loaded.status(), 200, 'A oferta publicada precisa estar disponível no navegador.');
  assert.equal((await loaded.json()).offer.canContract, true);
  await expect(page.getByRole('heading', { name: draft.title, exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Revisar contratação', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Preparar uma gravação', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Criar pedido simulado', exact: true })).toHaveCount(0);
  checks.push('normal_human_review_only_gate', 'missing_recording_actionable_before_checkout');
  const file = join(fixture.root, 'fala.wav');
  await promisify(execFile)(ffmpeg.path, [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=30',
    '-c:a',
    'pcm_s16le',
    file,
  ]);
  const bytes = await readFile(file),
    recordingId = randomUUID(),
    objectKey = `recordings/${recordingId}`;
  await fixture.storage.put(objectKey, Readable.from(bytes));
  await db.query(
    `INSERT INTO recordings(id,org_id,student_id,object_key,filename,mime_type,byte_length,duration_us,has_audio,has_video,container,probe,objective,purpose,scenario,maximum_seconds,source) VALUES($1,$2,$3,$4,'Fala AV11.wav','audio/wav',$5,30000000,true,false,'wav','{}','Explicar uma proposta com clareza','free','one_on_one',300,'upload')`,
    [recordingId, org.orgId, client.userId, objectKey, bytes.length],
  );
  async function createFromCurrentCheckout() {
    await expect(
      page.getByRole('heading', { name: 'Confira a contratação do serviço', exact: true }),
    ).toBeFocused();
    await page
      .getByLabel('Conferi o mentor, o escopo, o valor e as condições desta versão', { exact: true })
      .check();
    const order = (await (await action(page, own, 'POST', 'Criar pedido simulado', 201)).json())
      .order as MarketplaceOrder;
    await expect(page).toHaveURL(`${base}/app/services/${order.id}`);
    await action(page, `/api/marketplace/orders/${order.id}/simulate-payment`, 'POST', 'Simular pagamento');
    return order;
  }
  await page.reload();
  const order = await createFromCurrentCheckout();
  const reviewPath = `/api/marketplace/orders/${order.id}/human-review`,
    materialPath = `/api/marketplace/orders/${order.id}/materials`;
  async function grant(orderId: string, recordingIdToShare = recordingId) {
    const path = `/api/marketplace/orders/${orderId}/materials`,
      view = (await call(client, path)).json<MarketplaceMaterialsView>();
    const preview = (
      await call(client, `${path}/preview`, 'POST', {
        resource: { kind: 'recording', recordingId: recordingIdToShare },
        expectedMaterialsRevision: view.materialsRevision,
      })
    ).json<MaterialPreview>();
    return (
      await call(
        client,
        `${path}/grants`,
        'POST',
        {
          resource: preview.resource,
          expectedMaterialsRevision: view.materialsRevision,
          previewFingerprint: preview.previewFingerprint,
          noticeVersion: preview.noticeVersion,
          clientKey: randomUUID(),
          consentConfirmed: true,
        },
        201,
      )
    ).json<MaterialCommandResult>();
  }
  await page.getByRole('button', { name: 'Escolher gravação', exact: true }).click();
  await page.getByRole('radio', { name: new RegExp(`referência ${recordingId.slice(0, 8)}$`, 'u') }).check();
  await action(page, `${materialPath}/preview`, 'POST', 'Conferir autorização');
  await page
    .getByLabel('Autorizo este mentor a acessar esta gravação para este pedido e até o prazo informado', {
      exact: true,
    })
    .check();
  await action(page, `${materialPath}/grants`, 'POST', 'Autorizar gravação', 201);
  checks.push('direct_checkout_without_ai_credit_or_report', 'separate_material_consent_after_payment');
  await mentorPage.goto(`${base}/mentor/services/${order.id}`);
  await expect(
    mentorPage.getByRole('button', { name: 'Iniciar avaliação humana', exact: true }),
  ).toBeVisible();
  let releaseOrderRefresh!: () => void,
    orderRefreshHeld = false;
  const orderRefreshBarrier = new Promise<void>((resolve) => {
    releaseOrderRefresh = resolve;
  });
  const orderUrl = `**/api/marketplace/orders/${order.id}`;
  await mentorPage.route(orderUrl, async (route) => {
    const response = await route.fetch();
    orderRefreshHeld = true;
    await orderRefreshBarrier;
    await route.fulfill({ response });
  });
  await action(mentorPage, `${reviewPath}/start`, 'POST', 'Iniciar avaliação humana', 201);
  await expect.poll(() => orderRefreshHeld).toBe(true);
  await expect(
    mentorPage.getByRole('heading', { name: 'Rascunho privado da avaliação', exact: true }),
  ).toBeFocused();
  await mentorPage.keyboard.press('Tab');
  await expect(mentorPage.getByLabel('Resumo da avaliação', { exact: true })).toBeFocused();
  const firstText = 'Resumo humano privado: a mensagem precisa de uma ideia central explícita.';
  await mentorPage.getByLabel('Resumo da avaliação', { exact: true }).fill(firstText);
  releaseOrderRefresh();
  await expect(mentorPage.getByRole('heading', { name: 'Pagamento confirmado', exact: true })).toBeVisible();
  await expect(mentorPage.getByLabel('Resumo da avaliação', { exact: true })).toHaveValue(firstText);
  await expect(mentorPage.getByLabel('Resumo da avaliação', { exact: true })).toBeFocused();
  await mentorPage.unroute(orderUrl);
  checks.push('first_draft_text_and_focus_survive_financial_refresh');
  let review = (await call(mentor, reviewPath)).json<HumanReviewView>();
  assert.ok(review.deliveryDueAt);
  assert.equal(review.context?.modality, 'audio_only');
  await call(outsider, reviewPath, 'GET', undefined, 404);
  await mentorPage
    .getByLabel('Resumo da avaliação', { exact: true })
    .fill('Resumo humano privado: a mensagem precisa de uma ideia central explícita.');
  const strengths = mentorPage.getByLabel('Pontos fortes, um por linha', { exact: true });
  await strengths.fill('A fala mantém um ritmo que permite acompanhar a ideia.');
  await strengths.clear();
  await mentorPage
    .getByLabel('Prioridades para a próxima prática, uma por linha', { exact: true })
    .fill('Começar pela ideia central antes de apresentar os detalhes.\n\n');
  for (const criterion of review.context!.criteria) {
    const select = mentorPage.getByLabel(`Resultado · ${criterion.title}`, { exact: true });
    if (!criterion.observable) await expect(select).toBeDisabled();
    else if (criterion.id !== 'clarity') await select.selectOption('2');
    await mentorPage
      .getByLabel(`Observação · ${criterion.title}`, { exact: true })
      .fill(
        criterion.observable
          ? 'O trecho apresenta sinais observáveis, mas a evidência deste critério ainda é limitada.'
          : 'Este critério visual não pode ser observado em uma gravação somente de áudio.',
      );
    await mentorPage
      .getByLabel(`Próximo ajuste · ${criterion.title}`, { exact: true })
      .fill(
        criterion.observable
          ? 'Repita a ideia com uma pausa antes da conclusão.'
          : 'Se desejar praticar este critério, faça uma nova gravação em vídeo.',
      );
  }
  const criterion = review.context!.criteria.find((c) => c.observable)!;
  await mentorPage
    .getByRole('button', { name: `Adicionar trecho · ${criterion.title}`, exact: true })
    .click();
  const evidenceStart = mentorPage.getByLabel(`Início em segundos · ${criterion.title} · 1`, { exact: true });
  const evidenceEnd = mentorPage.getByLabel(`Fim em segundos · ${criterion.title} · 1`, { exact: true });
  await evidenceStart.fill('1.000001');
  await evidenceEnd.fill('3.000001');
  assert.equal(await evidenceStart.evaluate((element: HTMLInputElement) => element.checkValidity()), true);
  assert.equal(await evidenceEnd.evaluate((element: HTMLInputElement) => element.checkValidity()), true);
  await mentorPage
    .getByLabel(`Evidência do trecho · ${criterion.title} · 1`, { exact: true })
    .fill('A ideia principal começa a aparecer neste trecho.');
  await action(mentorPage, `${reviewPath}/draft`, 'PUT', 'Salvar rascunho da avaliação');
  const savedDraft = (await call(mentor, reviewPath)).json<HumanReviewView>().draft!;
  assert.deepEqual(savedDraft.strengths, []);
  assert.deepEqual(savedDraft.practicePlan, ['Começar pela ideia central antes de apresentar os detalhes.']);
  checks.push('clearing_optional_lines_and_trailing_newline_remain_deliverable');
  assert.equal(
    savedDraft.observations.find((item) => item.criterionId === criterion.id)!.evidence[0].startUs,
    1_000_001,
  );
  assert.equal(
    savedDraft.observations.find((item) => item.criterionId === criterion.id)!.evidence[0].endUs,
    3_000_001,
  );
  await mentorPage.reload();
  await expect(mentorPage.getByLabel('Resumo da avaliação', { exact: true })).toHaveValue(
    'Resumo humano privado: a mensagem precisa de uma ideia central explícita.',
  );
  const before = (await call(client, reviewPath)).json<HumanReviewView>();
  assert.equal(before.draft, null);
  assert.equal(before.latest, null);
  assert.ok(!JSON.stringify(before).includes('Resumo humano privado'));
  checks.push(
    'explicit_work_start_and_frozen_audio_context',
    'mentor_private_draft_survives_reload',
    'audio_visual_score_disabled',
    'insufficient_evidence_without_invented_grade',
    'temporal_evidence_in_media_bounds',
  );
  await mentorPage.getByLabel(`Fim em segundos · ${criterion.title} · 1`, { exact: true }).fill('31');
  await action(mentorPage, `${reviewPath}/draft`, 'PUT', 'Salvar rascunho da avaliação');
  await mentorPage.getByRole('button', { name: 'Conferir entrega da avaliação', exact: true }).click();
  await mentorPage
    .getByLabel('Conferi as observações, os trechos e as prioridades desta versão', { exact: true })
    .check();
  await action(mentorPage, `${reviewPath}/submit`, 'POST', 'Entregar avaliação humana', 400);
  await expect(mentorPage.locator('.human-review-editor').getByRole('alert')).toContainText(
    'limites dos trechos',
  );
  await expect(mentorPage.getByLabel('Resumo da avaliação', { exact: true })).toBeEnabled();
  await mentorPage.getByLabel(`Fim em segundos · ${criterion.title} · 1`, { exact: true }).fill('3');
  await action(mentorPage, `${reviewPath}/draft`, 'PUT', 'Salvar rascunho da avaliação');
  checks.push('invalid_evidence_keeps_draft_editable');
  await mentorPage.getByRole('button', { name: 'Conferir entrega da avaliação', exact: true }).click();
  await expect(
    mentorPage.getByRole('heading', { name: 'Confira a versão a entregar', exact: true }),
  ).toBeFocused();
  await expect(
    mentorPage.getByRole('button', { name: 'Entregar avaliação humana', exact: true }),
  ).toBeDisabled();
  await mentorPage
    .getByLabel('Conferi as observações, os trechos e as prioridades desta versão', { exact: true })
    .check();
  let submitKey = '',
    submitCalls = 0;
  await mentorPage.route(`**${reviewPath}/submit`, async (route) => {
    const body = route.request().postDataJSON() as { clientKey: string };
    if (++submitCalls === 1) {
      submitKey = body.clientKey;
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      await route.abort('failed');
    } else {
      assert.equal(body.clientKey, submitKey);
      await route.continue();
    }
  });
  await mentorPage.getByRole('button', { name: 'Entregar avaliação humana', exact: true }).click();
  await expect(mentorPage.locator('.human-review-editor').getByRole('alert')).toBeVisible();
  await action(mentorPage, `${reviewPath}/submit`, 'POST', 'Entregar avaliação humana');
  await mentorPage.unroute(`**${reviewPath}/submit`);
  review = (await call(client, reviewPath)).json<HumanReviewView>();
  assert.equal(review.latest?.version, 1);
  assert.equal(submitCalls, 2);
  const firstVersion = review.latest;
  await page.getByRole('button', { name: 'Atualizar avaliação humana', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Devolutiva do mentor · versão 1', exact: true }),
  ).toBeVisible();
  await expect(page.locator('.human-review')).toContainText(
    'Evidência insuficiente ou critério não observável; sem nota.',
  );
  checks.push('delivery_preview_and_author_attribution', 'delivery_response_loss_single_version');
  await page.getByRole('button', { name: 'Pedir esclarecimento ou ajuste', exact: true }).click();
  await page
    .getByLabel('Sua dúvida ou ajuste solicitado', { exact: true })
    .fill('Pode esclarecer como tornar a abertura mais direta?');
  await action(page, `${reviewPath}/clarification`, 'POST', 'Enviar pedido de esclarecimento');
  await mentorPage.getByRole('button', { name: 'Atualizar avaliação humana', exact: true }).click();
  await expect(
    mentorPage.getByText('Pode esclarecer como tornar a abertura mais direta?', { exact: true }),
  ).toBeVisible();
  await mentorPage
    .getByLabel('Resumo da avaliação', { exact: true })
    .fill('Versão esclarecida: comece dizendo sua recomendação em uma frase.');
  await action(mentorPage, `${reviewPath}/draft`, 'PUT', 'Salvar rascunho da avaliação');
  await mentorPage.getByRole('button', { name: 'Conferir entrega da avaliação', exact: true }).click();
  await mentorPage
    .getByLabel('Conferi as observações, os trechos e as prioridades desta versão', { exact: true })
    .check();
  await action(mentorPage, `${reviewPath}/submit`, 'POST', 'Entregar avaliação humana', 201);
  const originalVersion = (await call(client, `${reviewPath}/versions/1`)).json<HumanReviewDelivery>();
  assert.deepEqual(originalVersion, firstVersion);
  await page.getByRole('button', { name: 'Atualizar avaliação humana', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Devolutiva do mentor · versão 2', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pedir esclarecimento ou ajuste', exact: true })).toHaveCount(
    0,
  );
  await page.getByLabel('Versão da avaliação', { exact: true }).selectOption('1');
  await expect(page.locator('.human-review')).toContainText(
    'Resumo humano privado: a mensagem precisa de uma ideia central explícita.',
  );
  await page.getByRole('button', { name: 'Aceitar avaliação humana', exact: true }).click();
  await action(page, `${reviewPath}/accept`, 'POST', 'Confirmar aceite da avaliação');
  await expect(page.locator('.human-review')).toContainText('Avaliação aceita');
  await page.getByRole('link', { name: 'Praticar a partir desta avaliação', exact: true }).click();
  await expect(page).toHaveURL(`${base}/app/recordings?previousRecordingId=${recordingId}`);
  checks.push(
    'one_clarification_round',
    'append_only_new_delivery_preserves_original',
    'explicit_acceptance_not_silence',
    'next_practice_from_owned_recording',
  );
  step = 'compra por proposta com vídeo sintético e cancelamento após início';
  const videoPath = join(fixture.root, 'fala-video.webm');
  await promisify(execFile)(ffmpeg.path, [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    'testsrc2=size=160x120:rate=5', '-t', '4', '-c:v', 'libvpx', '-b:v', '120k', '-an', videoPath,
  ]);
  const videoBytes = await readFile(videoPath), videoId = randomUUID(), videoKey = `recordings/${videoId}`;
  await fixture.storage.put(videoKey, Readable.from(videoBytes));
  await db.query(`INSERT INTO recordings(id,org_id,student_id,object_key,filename,mime_type,byte_length,
    duration_us,has_audio,has_video,container,probe,objective,purpose,scenario,maximum_seconds,source)
    VALUES($1,$2,$3,$4,'Vídeo AV11.webm','video/webm',$5,4000000,false,true,'webm','{}',
      'Praticar presença visual','free','one_on_one',300,'upload')`,
  [videoId, org.orgId, client.userId, videoKey, videoBytes.length]);
  let request = (
    await call(
      client,
      '/api/marketplace/me/requests',
      'POST',
      {
        clientKey: randomUUID(),
        draft: {
          ...newRequestDraft('human_review'),
          title: 'Avaliar a clareza da minha ideia',
          objective: 'Quero avaliar uma fala e entender o que praticar em seguida.',
          language: 'Português',
        },
      },
      201,
    )
  ).json<OwnRequest>();
  request = (
    await call(client, `/api/marketplace/me/requests/${request.id}/publish`, 'POST', {
      expectedRevision: request.revision,
      previewConfirmed: true,
    })
  ).json<OwnRequest>();
  const input = { expectedRequestVersion: request.published!.version, draft, validForHours: 12 },
    proposalPreview = (
      await call(mentor, `/api/marketplace/requests/${request.id}/proposals/preview`, 'POST', input)
    ).json<ProposalPreview>();
  const proposal = (
    await call(
      mentor,
      `/api/marketplace/requests/${request.id}/proposals`,
      'POST',
      { ...input, clientKey: randomUUID(), policyVersion: proposalPreview.policyVersion },
      201,
    )
  ).json<{ proposal: MarketplaceProposal }>().proposal;
  await call(client, `/api/marketplace/me/requests/${request.id}/select`, 'POST', {
    clientKey: randomUUID(),
    expectedRequestRevision: request.revision,
    proposalId: proposal.id,
    expectedProposalRevision: proposal.revision,
    proposalVersion: proposal.version,
  });
  await page.goto(`${base}/app/proposals/${proposal.id}`);
  await page.getByRole('link', { name: 'Revisar contratação', exact: true }).click();
  const second = await createFromCurrentCheckout();
  await grant(second.id, videoId);
  await mentorPage.goto(`${base}/mentor/services/${second.id}`);
  const player = mentorPage.locator('.service-materials video');
  await expect(player).toBeVisible();
  await player.evaluate(async (video: HTMLVideoElement) => { video.muted = true; await video.play(); });
  await expect.poll(() => player.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(0);
  await player.evaluate((video: HTMLVideoElement) => video.pause());
  await action(
    mentorPage,
    `/api/marketplace/orders/${second.id}/human-review/start`,
    'POST',
    'Iniciar avaliação humana',
    201,
  );
  const videoReview = (await call(mentor, `/api/marketplace/orders/${second.id}/human-review`)).json<HumanReviewView>();
  assert.equal(videoReview.context?.modality, 'video_only');
  assert.equal(videoReview.context.criteria.find((criterion) => criterion.modality === 'audio')?.observable, false);
  assert.equal(videoReview.context.criteria.find((criterion) => criterion.modality === 'visual')?.observable, true);
  checks.push('proposal_with_real_synthetic_video_and_visual_criteria');
  await expect(mentorPage.getByRole('heading', { name: 'Pagamento confirmado', exact: true })).toBeVisible();
  await mentorPage.getByRole('button', { name: 'Cancelar pedido de serviço', exact: true }).click();
  await expect(
    mentorPage.getByRole('heading', { name: 'Confirmar cancelamento', exact: true }).locator('..'),
  ).toContainText('reembolso integral');
  await mentorPage.getByRole('button', { name: 'Manter pedido', exact: true }).click();
  await page.reload();
  await page.getByRole('button', { name: 'Solicitar cancelamento do serviço', exact: true }).click();
  await action(
    page,
    `/api/marketplace/orders/${second.id}/cancel`,
    'POST',
    'Enviar solicitação de cancelamento',
  );
  await expect(page.locator('main')).toContainText(
    'Há uma solicitação de cancelamento em análise pela operação.',
  );
  const pending = (await call(client, `/api/marketplace/orders/${second.id}`)).json<{
    order: MarketplaceOrder;
  }>().order;
  assert.equal(pending.cancellationPending, true);
  assert.equal(pending.paymentStatus, 'approved');
  assert.equal(pending.status, 'awaiting_inputs');
  checks.push('proposal_checkout_uses_same_media_precheck', 'post_start_cancel_requires_operation');
  await page.goto(`${base}/offers/${offer.id}`);
  await page.getByRole('link', { name: 'Revisar contratação', exact: true }).click();
  const third = await createFromCurrentCheckout();
  const thirdGrant = await grant(third.id);
  const thirdReview = `/api/marketplace/orders/${third.id}/human-review`;
  await call(
    mentor,
    `${thirdReview}/start`,
    'POST',
    {
      expectedRevision: 0,
      clientKey: randomUUID(),
      grantId: thirdGrant.materials.grants.find((item) => item.kind === 'recording')!.id,
    },
    201,
  );
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Pagamento confirmado', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Revogar acesso à gravação', exact: true }).click();
  await action(
    page,
    `/api/marketplace/orders/${third.id}/materials/${thirdGrant.materials.grants[0].id}/revoke`,
    'POST',
    'Confirmar revogação da gravação',
  );
  await expect(page.locator('.service-order-status')).toContainText(
    'Há uma solicitação de cancelamento em análise pela operação.',
  );
  await expect(page.locator('.service-materials video, .service-materials audio')).toHaveCount(0);
  const frozen = (await call(mentor, thirdReview)).json<HumanReviewView>();
  assert.equal(frozen.canDraft, false);
  assert.equal(frozen.canDeliver, false);
  checks.push('revoking_started_material_refreshes_order_and_freezes_work');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/app/services/${order.id}`);
  await expect(
    page.getByRole('heading', { name: 'Devolutiva do mentor · versão 2', exact: true }),
  ).toBeVisible();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await mkdir(resolve('.data'), { recursive: true });
  await page.screenshot({ path: resolve('.data/av11-human-review-mobile.png'), fullPage: true });
  assert.equal((await getWallet(db, { orgId: org.orgId, userId: client.userId })).available, 0);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM wallet_entries')).rows[0].n, walletBefore);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM evaluation_requests')).rows[0].n, 0);
  assert.deepEqual(errors, []);
  checks.push('mobile_layout_and_keyboard_focus', 'zero_ai_credit_and_no_ai_report_or_consumption');
  await writeFile(
    artifact,
    JSON.stringify(
      {
        ok: true,
        phase: 'AV11',
        recordedAt: new Date().toISOString(),
        head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        syntheticOnly: true,
        pageErrors: errors,
        screenshots: ['av11-human-review-mobile.png'],
        checks,
      },
      null,
      2,
    ),
  );
  process.stdout.write(`AV11 Chromium: ${checks.length} critérios de avaliação humana passaram.\n`);
} catch (error) {
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(
    artifact,
    JSON.stringify(
      {
        ok: false,
        phase: 'AV11',
        step,
        syntheticOnly: true,
        pageErrors: errors,
        responses,
        error: redact(error instanceof Error ? (error.stack ?? error.message) : String(error)),
      },
      null,
      2,
    ),
  );
  process.stderr.write(`AV11 Chromium falhou em ${step}; consulte o artefato local.\n`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
}
