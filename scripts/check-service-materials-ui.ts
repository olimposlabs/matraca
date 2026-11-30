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
import type { CheckoutPreview, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type {
  MaterialCandidate,
  MaterialCandidatesPage,
  MaterialCommandResult,
  MaterialGrantView,
  MaterialKind,
  MaterialPreview,
  MarketplaceMaterialsView,
} from '../server/marketplace-material-contract.js';
import {
  MockEvaluationProvider,
  validateEvaluationReport,
  type EvaluationContext,
} from '../server/evaluation/provider.js';
import {
  createPasswordFixture,
  passwordHeaders,
  testPassword,
  type PasswordUser,
} from '../tests/password-identity-fixture.js';

const port = 3028,
  base = `http://av03-matraca.localhost:${port}`;
const artifact = resolve('.data/av10-service-materials-results.json');
const previousPort = process.env.APP_PUBLIC_PORT;
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined, browser: Browser | undefined;
let step = 'preparação';
const errors: string[] = [],
  checks: string[] = [];
const redact = (value: string) =>
  value.replaceAll(testPassword, '[REDACTED]').replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({
    host: 'av03-matraca.localhost',
    marketplaceCheckoutFixture: { services: ['human_review'] },
  });
  const { app, db, org } = fixture;
  const central = await fixture.tenant('backoffice', 'av03-backoffice.localhost');
  const client = await fixture.seedUser({ name: 'Cliente privado AV10', password: testPassword });
  const mentors = await Promise.all(
    [1, 2].map((n) =>
      fixture!.seedUser({ name: `Conta privada ${n}`, roles: ['mentor'], password: testPassword }),
    ),
  );
  const outsider = await fixture.seedUser({ password: testPassword });
  const operator = await fixture.seedUser({ org: central, roles: ['operator'], password: testPassword });
  const sessions = new Map<string, string>();
  for (const user of [client, ...mentors, outsider, operator])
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
  const paid: MarketplaceOrder[] = [];
  for (const [index, mentor] of mentors.entries()) {
    await db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [
      org.orgId,
      mentor.userId,
    ]);
    const professional: ProfessionalProfile = {
      displayName: `Mentor público AV10 ${index + 1}`,
      bio: 'Ajudo pessoas a apresentar ideias de forma clara com prática e observação.',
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
      reason: 'Aprovação sintética AV10.',
    });
    const draft = {
      ...newOfferDraft('human_review'),
      title: `Avaliação humana AV10 ${index + 1}`,
      description: 'Avaliação humana de uma fala, com escopo e condições definidos.',
      objectives: ['Explicar uma ideia'],
      included: ['Uma avaliação do arquivo'],
      requiredInputs: ['Gravação do cliente'],
      language: 'Português',
      priceCents: 10000,
      capacity: 3,
    };
    let offer = (
      await call(mentor, '/api/marketplace/me/offers', 'POST', { clientKey: randomUUID(), draft }, 201)
    ).json<{ offer: OwnOffer }>().offer;
    const preview = (
      await call(mentor, `/api/marketplace/me/offers/${offer.id}/preview`)
    ).json<OfferPreview>();
    offer = (
      await call(mentor, `/api/marketplace/me/offers/${offer.id}/publish`, 'POST', {
        expectedRevision: offer.revision,
        policyVersion: preview.policyVersion,
      })
    ).json<{ offer: OwnOffer }>().offer;
    const source = { kind: 'offer', offerId: offer.id, offerVersion: offer.published!.version };
    const checkout = (
      await call(client, '/api/marketplace/me/orders/preview', 'POST', { source })
    ).json<CheckoutPreview>();
    const order = (
      await call(
        client,
        '/api/marketplace/me/orders',
        'POST',
        {
          source,
          previewFingerprint: checkout.previewFingerprint,
          clientKey: randomUUID(),
          termsConfirmed: true,
        },
        201,
      )
    ).json<{ order: MarketplaceOrder }>().order;
    paid.push(
      (
        await call(client, `/api/marketplace/orders/${order.id}/simulate-payment`, 'POST', {
          eventId: randomUUID(),
        })
      ).json<{ order: MarketplaceOrder }>().order,
    );
  }
  const file = join(fixture.root, 'synthetic.wav');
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
  const bytes = await readFile(file);
  async function recording(user: PasswordUser, label: string, ageDays = 0) {
    const id = randomUUID(),
      key = `recordings/${id}`;
    await fixture!.storage.put(key, Readable.from(bytes));
    await db.query(
      `INSERT INTO recordings(id,org_id,student_id,object_key,filename,mime_type,byte_length,duration_us,has_audio,has_video,container,probe,objective,purpose,scenario,maximum_seconds,source,created_at)
      VALUES($1,$2,$3,$4,$5,'audio/wav',$6,30000000,true,false,'wav','{}',$5,'free','one_on_one',300,'upload',clock_timestamp()-$7::integer*interval '1 day')`,
      [id, user.orgId, user.userId, key, label, bytes.length, ageDays],
    );
    return id;
  }
  const original = await recording(client, 'Fala principal AV10'),
    replacement = await recording(client, 'Outra fala AV10');
  const old = await recording(client, 'Fala com prazo insuficiente AV10', 28),
    foreign = await recording(outsider, 'Fala privada alheia');
  const evaluationId = randomUUID();
  const context: EvaluationContext = {
    requestId: evaluationId,
    recording: { id: original, durationMicroseconds: 30000000, hasAudio: true, hasVideo: false },
    objective: 'CONTEXTO_PRIVADO_NAO_COMPARTILHADO',
    purpose: 'free',
    audienceScenario: 'one_on_one',
    activity: null,
    rubricVersion: 'matraca-v1',
    criteria: [
      {
        id: 'clarity',
        title: 'Clareza',
        weight: 1,
        modality: 'audio',
        descriptors: ['Inicial', 'Parcial', 'Consistente', 'Adaptado'],
      },
    ],
    learner: { profession: 'PROFISSAO_PRIVADA' },
    recentResults: [],
  };
  const report = validateEvaluationReport(
    await new MockEvaluationProvider().evaluate(context, {
      attempt: 1,
      scenario: 'success',
      signal: new AbortController().signal,
    }),
    context,
  );
  await db.query(
    `INSERT INTO evaluation_requests(id,org_id,student_id,recording_id,client_key,status,scenario,context,credits,completed_at,provider)
    VALUES($1,$2,$3,$4,$5,'completed','success',$6,1,clock_timestamp(),'mock')`,
    [evaluationId, org.orgId, client.userId, original, randomUUID(), context],
  );
  const entry = randomUUID();
  await db.query('INSERT INTO wallets(org_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [
    org.orgId,
    client.userId,
  ]);
  await db.query(
    `INSERT INTO wallet_entries(id,org_id,user_id,delta,kind,source,source_ref,event_key,fingerprint,reason) VALUES($1,$2,$3,-1,'consumption','evaluation',$4,$4,'synthetic','Relatório sintético anterior ao serviço')`,
    [entry, org.orgId, client.userId, evaluationId],
  );
  await db.query(
    'INSERT INTO evaluation_results(request_id,org_id,student_id,report,consumption_entry_id) VALUES($1,$2,$3,$4,$5)',
    [evaluationId, org.orgId, client.userId, report, entry],
  );
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'],
  });
  async function newPage() {
    const page = await (
      await browser!.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' })
    ).newPage();
    page.on('pageerror', (cause) => errors.push(redact(cause.message)));
    return page;
  }
  async function action(page: Page, path: string, label: string, status = 200) {
    step = `POST ${path} → ${status}`;
    const pending = page.waitForResponse(
      (r) => new URL(r.url()).pathname === path && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: label, exact: true }).click();
    const response = await pending;
    assert.equal(response.status(), status, step);
    return response;
  }
  async function login(page: Page, user: PasswordUser, destination: string) {
    const origin = `http://${user.host}:${port}`;
    await page.goto(`${origin}/login`);
    await page.getByLabel('Seu e-mail', { exact: true }).fill(user.email);
    await page.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await action(page, '/api/auth/login', 'Entrar');
    await expect(page).toHaveURL(`${origin}${destination}`);
  }
  const page = await newPage(),
    mentorPage = await newPage(),
    otherMentorPage = await newPage(),
    office = await newPage();
  await login(page, client, '/app/today');
  await login(mentorPage, mentors[0], '/mentor');
  await login(otherMentorPage, mentors[1], '/mentor');
  await login(office, operator, '/backoffice');
  const path = `/api/marketplace/orders/${paid[0].id}/materials`,
    otherPath = `/api/marketplace/orders/${paid[1].id}/materials`;
  const originalMoney = (
    await db.query(
      'SELECT id,status,revision,gross_cents,commission_cents,mentor_cents FROM marketplace_orders ORDER BY id',
    )
  ).rows;
  const originalCounts = (
    await db.query(
      'SELECT (SELECT count(*)::int FROM wallet_entries) AS wallet,(SELECT count(*)::int FROM evaluation_requests) AS evaluations,(SELECT count(*)::int FROM marketplace_money_entries) AS money',
    )
  ).rows[0];
  async function materials(user = client, target = path) {
    return (await call(user, target)).json<MarketplaceMaterialsView>();
  }
  async function candidate(kind: MaterialKind, id: string) {
    const list = (await call(client, `${path}/candidates?kind=${kind}`)).json<MaterialCandidatesPage>();
    const found = list.candidates.find((c) =>
      c.resource.kind === 'recording' ? c.resource.recordingId === id : c.resource.evaluationId === id,
    );
    assert.ok(found);
    return found;
  }
  async function choose(value: MaterialCandidate) {
    await page
      .getByRole('button', {
        name:
          value.resource.kind === 'recording' ? 'Escolher gravação' : 'Escolher relatório de IA, opcional',
        exact: true,
      })
      .click();
    const resourceId =
      value.resource.kind === 'recording' ? value.resource.recordingId : value.resource.evaluationId;
    await page.getByRole('radio', { name: new RegExp(`referência ${resourceId.slice(0, 8)}$`, 'u') }).check();
    await action(page, `${path}/preview`, 'Conferir autorização');
    await expect(page.getByRole('heading', { name: 'Confira esta autorização', exact: true })).toBeFocused();
    const label = value.resource.kind === 'recording' ? 'Autorizar gravação' : 'Autorizar relatório de IA';
    await expect(page.getByRole('button', { name: label, exact: true })).toBeDisabled();
  }
  async function confirm(kind: MaterialKind, status = 201) {
    await page
      .getByLabel(
        kind === 'recording'
          ? 'Autorizo este mentor a acessar esta gravação para este pedido e até o prazo informado'
          : 'Autorizo separadamente o acesso a este relatório de IA para este pedido e até o prazo informado',
        { exact: true },
      )
      .check();
    return (await (
      await action(
        page,
        `${path}/grants`,
        kind === 'recording' ? 'Autorizar gravação' : 'Autorizar relatório de IA',
        status,
      )
    ).json()) as MaterialCommandResult;
  }
  async function revoke(kind: MaterialKind, grant: MaterialGrantView) {
    await page
      .getByRole('button', {
        name: kind === 'recording' ? 'Revogar acesso à gravação' : 'Revogar acesso ao relatório',
        exact: true,
      })
      .click();
    if (kind === 'recording')
      await expect(
        page.getByText('Revogar esta gravação também encerra os relatórios autorizados a partir dela.', {
          exact: false,
        }),
      ).toBeVisible();
    return (await (
      await action(
        page,
        `${path}/${grant.id}/revoke`,
        kind === 'recording' ? 'Confirmar revogação da gravação' : 'Confirmar revogação do relatório',
      )
    ).json()) as MaterialCommandResult;
  }
  step = 'sem autorização, candidatos privados e prazo insuficiente';
  await page.goto(`${base}/app/services/${paid[0].id}`);
  await expect(
    page.getByText('Aguardando uma gravação autorizada pelo cliente.', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Escolher relatório de IA, opcional', exact: true }),
  ).toHaveCount(0);
  await call(mentors[0], `${path}/candidates?kind=recording`, 'GET', undefined, 403);
  await call(outsider, path, 'GET', undefined, 404);
  const privateCandidates = (
    await call(client, `${path}/candidates?kind=recording`)
  ).json<MaterialCandidatesPage>();
  assert.ok(!JSON.stringify(privateCandidates).includes(foreign));
  const limited = await candidate('recording', old);
  assert.equal(limited.available, false);
  assert.equal(limited.reason, 'insufficient_retention');
  checks.push(
    'no_access_from_payment_alone',
    'private_candidates_and_foreign_resource_isolation',
    'retention_covers_delivery_and_clarification',
  );
  step = 'autorização explícita da gravação, replay sem prorrogação';
  await choose(await candidate('recording', original));
  await expect(page.locator('.service-material-consent')).toContainText('Mentor público AV10 1');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM marketplace_material_grants')).rows[0].n, 0);
  let firstGrant: MaterialGrantView | undefined,
    firstKey = '',
    requests = 0;
  await page.route(`**${path}/grants`, async (route) => {
    const payload = route.request().postDataJSON() as { clientKey: string };
    if (++requests === 1) {
      firstKey = payload.clientKey;
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      const result = (await response.json()) as MaterialCommandResult;
      firstGrant = result.materials.grants.find((g) => g.kind === 'recording' && g.available);
      await route.abort('failed');
    } else {
      assert.equal(payload.clientKey, firstKey);
      await route.continue();
    }
  });
  await page
    .getByLabel('Autorizo este mentor a acessar esta gravação para este pedido e até o prazo informado', {
      exact: true,
    })
    .check();
  await page.getByRole('button', { name: 'Autorizar gravação', exact: true }).click();
  await expect(page.locator('.service-material-consent').getByRole('alert')).toBeVisible();
  const replay = await confirm('recording', 200);
  await page.unroute(`**${path}/grants`);
  const primary = replay.materials.grants.find((g) => g.kind === 'recording' && g.available)!;
  assert.ok(primary);
  assert.equal(primary.id, firstGrant!.id);
  assert.equal(primary.expiresAt, firstGrant!.expiresAt);
  assert.equal(requests, 2);
  assert.equal(replay.materials.state, 'ready');
  assert.equal(replay.materials.grants.filter((g) => g.kind === 'evaluation_report').length, 0);
  checks.push(
    'preview_without_grant',
    'specific_explicit_human_consent',
    'grant_replay_preserves_id_and_deadline',
    'recording_does_not_share_ai_report',
  );
  const schoolRequests: string[] = [];
  mentorPage.on('request', (request) => {
    if (/^\/api\/(recordings|evaluations)(\/|$)/u.test(new URL(request.url()).pathname))
      schoolRequests.push(new URL(request.url()).pathname);
  });
  await mentorPage.goto(`${base}/mentor/services/${paid[0].id}`);
  await expect(mentorPage.getByLabel('Áudio autorizado neste pedido', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      mentorPage
        .getByLabel('Áudio autorizado neste pedido', { exact: true })
        .evaluate((node: HTMLAudioElement) => node.readyState),
    )
    .toBeGreaterThan(0);
  const mediaUrl = `${path}/${primary.id}/media`;
  const range = await mentorPage
    .context()
    .request.get(`${base}${mediaUrl}`, { headers: { range: 'bytes=0-15' } });
  assert.equal(range.status(), 206);
  assert.equal((await range.body()).length, 16);
  assert.equal((await mentorPage.context().request.head(`${base}${mediaUrl}`)).status(), 200);
  assert.equal((await otherMentorPage.context().request.get(`${base}${mediaUrl}`)).status(), 404);
  await expect(
    mentorPage.getByRole('button', { name: 'Abrir relatório de IA autorizado', exact: true }),
  ).toHaveCount(0);
  assert.deepEqual(schoolRequests, []);
  checks.push(
    'contractual_player_head_range_and_download_boundary',
    'other_mentor_has_no_access',
    'no_school_or_general_history_calls',
  );
  step = 'relatório existente com consentimento separado e projeção restrita';
  await choose(await candidate('evaluation_report', evaluationId));
  const reportResult = await confirm('evaluation_report');
  let reportGrant = reportResult.materials.grants.find((g) => g.kind === 'evaluation_report' && g.available)!;
  assert.equal(reportGrant.parentGrantId, primary.id);
  assert.ok(reportGrant.expiresAt <= primary.expiresAt);
  await mentorPage.getByRole('button', { name: 'Atualizar materiais', exact: true }).click();
  await mentorPage.getByRole('button', { name: 'Abrir relatório de IA autorizado', exact: true }).click();
  await expect(
    mentorPage.getByRole('heading', { name: 'Relatório de IA simulado autorizado', exact: true }),
  ).toBeVisible();
  const reportUrl = `${path}/${reportGrant.id}/report`;
  const body = await (await mentorPage.context().request.get(`${base}${reportUrl}`)).json();
  for (const forbidden of [
    client.userId,
    client.email,
    original,
    evaluationId,
    'PROFISSAO_PRIVADA',
    'CONTEXTO_PRIVADO_NAO_COMPARTILHADO',
    'usage',
  ])
    assert.ok(!JSON.stringify(body).includes(forbidden));
  const exported = await mentorPage.context().request.get(`${base}${path}/${reportGrant.id}/export`);
  assert.equal(exported.status(), 200);
  checks.push(
    'separate_dependent_report_consent',
    'existing_report_without_private_context',
    'report_export_under_same_grant',
  );
  step = 'operação sem conteúdo e revogação independente do relatório';
  await office.goto(`http://${central.host}:${port}/backoffice/marketplace/orders/${paid[0].id}`);
  await expect(office.getByRole('heading', { name: 'Materiais deste serviço', exact: true })).toBeVisible();
  await expect(office.locator('audio,video')).toHaveCount(0);
  await expect(
    office.getByRole('button', { name: 'Abrir relatório de IA autorizado', exact: true }),
  ).toHaveCount(0);
  await revoke('evaluation_report', reportGrant);
  await mentorPage.getByRole('button', { name: 'Atualizar materiais', exact: true }).click();
  await expect(
    mentorPage.getByRole('heading', { name: 'Relatório de IA simulado autorizado', exact: true }),
  ).toHaveCount(0);
  assert.equal((await mentorPage.context().request.get(`${base}${reportUrl}`)).status(), 403);
  assert.equal(
    (
      await mentorPage.context().request.get(`${base}${mediaUrl}`, { headers: { range: 'bytes=0-15' } })
    ).status(),
    206,
  );
  checks.push('operation_state_without_content', 'report_revocation_preserves_recording');
  step = 'outro pedido preservado e revogação em cascata';
  const otherView = await materials(client, otherPath);
  const otherPreview = (
    await call(client, `${otherPath}/preview`, 'POST', {
      resource: { kind: 'recording', recordingId: original },
      expectedMaterialsRevision: otherView.materialsRevision,
    })
  ).json<MaterialPreview>();
  const otherResult = (
    await call(
      client,
      `${otherPath}/grants`,
      'POST',
      {
        resource: otherPreview.resource,
        expectedMaterialsRevision: otherView.materialsRevision,
        previewFingerprint: otherPreview.previewFingerprint,
        noticeVersion: otherPreview.noticeVersion,
        clientKey: randomUUID(),
        consentConfirmed: true,
      },
      201,
    )
  ).json<MaterialCommandResult>();
  const otherGrant = otherResult.materials.grants.find((g) => g.available)!;
  await choose(await candidate('evaluation_report', evaluationId));
  reportGrant = (await confirm('evaluation_report')).materials.grants.find(
    (g) => g.kind === 'evaluation_report' && g.available,
  )!;
  await revoke('recording', primary);
  await mentorPage.getByRole('button', { name: 'Atualizar materiais', exact: true }).click();
  await expect(mentorPage.locator('audio,video')).toHaveCount(0);
  for (const method of ['get', 'head'] as const)
    assert.equal(
      (
        await mentorPage.context().request[method](`${base}${mediaUrl}`, { headers: { range: 'bytes=-16' } })
      ).status(),
      403,
    );
  assert.equal(
    (await mentorPage.context().request.get(`${base}${path}/${reportGrant.id}/export`)).status(),
    403,
  );
  assert.equal(
    (
      await otherMentorPage
        .context()
        .request.get(`${base}${otherPath}/${otherGrant.id}/media`, { headers: { range: 'bytes=0-15' } })
    ).status(),
    206,
  );
  checks.push(
    'primary_revocation_cascades_to_report',
    'known_urls_denied_after_revocation',
    'another_order_grant_preserved',
  );
  step = 'substituição exige novo consentimento e não transfere relatório';
  await choose(await candidate('recording', original));
  const renewed = (await confirm('recording')).materials.grants.find(
    (g) => g.kind === 'recording' && g.available,
  )!;
  assert.notEqual(renewed.id, primary.id);
  await choose(await candidate('evaluation_report', evaluationId));
  await confirm('evaluation_report');
  await page.getByRole('button', { name: 'Escolher gravação', exact: true }).click();
  await expect(
    page.getByText('Substituir a gravação revoga a autorização anterior e qualquer relatório ligado a ela.', {
      exact: false,
    }),
  ).toBeVisible();
  const replacementCandidate = await candidate('recording', replacement);
  assert.equal(replacementCandidate.resource.kind, 'recording');
  await page.getByRole('radio', { name: new RegExp(`referência ${replacement.slice(0, 8)}$`, 'u') }).check();
  await action(page, `${path}/preview`, 'Conferir autorização');
  const replaced = await confirm('recording');
  assert.equal(
    replaced.materials.grants.filter((g) => g.kind === 'evaluation_report' && g.available).length,
    0,
  );
  assert.equal((await mentorPage.context().request.get(`${base}${path}/${renewed.id}/media`)).status(), 403);
  checks.push('replacement_revokes_old_parent_and_report');
  step = 'móvel, teclado e estado financeiro preservado';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Escolher gravação', exact: true }).click();
  await expect(page.getByRole('radio').first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Escolha sua gravação', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('radio').first()).toBeFocused();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.getByRole('button', { name: 'Fechar seleção de material', exact: true }).click();
  await mkdir(resolve('.data'), { recursive: true });
  await page.screenshot({ path: resolve('.data/av10-materials-mobile.png'), fullPage: true });
  assert.deepEqual(
    (
      await db.query(
        'SELECT id,status,revision,gross_cents,commission_cents,mentor_cents FROM marketplace_orders ORDER BY id',
      )
    ).rows,
    originalMoney,
  );
  assert.deepEqual(
    (
      await db.query(
        'SELECT (SELECT count(*)::int FROM wallet_entries) AS wallet,(SELECT count(*)::int FROM evaluation_requests) AS evaluations,(SELECT count(*)::int FROM marketplace_money_entries) AS money',
      )
    ).rows[0],
    originalCounts,
  );
  checks.push('mobile_keyboard', 'financial_state_and_ai_consumption_unchanged');
  assert.deepEqual(errors, []);
  await writeFile(
    artifact,
    JSON.stringify(
      {
        ok: true,
        phase: 'AV10',
        recordedAt: new Date().toISOString(),
        head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        syntheticOnly: true,
        pageErrors: errors,
        screenshots: ['av10-materials-mobile.png'],
        checks,
      },
      null,
      2,
    ),
  );
  process.stdout.write(`AV10 Chromium: ${checks.length} critérios de consentimento e acesso passaram.\n`);
} catch (error) {
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(
    artifact,
    JSON.stringify(
      {
        ok: false,
        phase: 'AV10',
        step,
        syntheticOnly: true,
        pageErrors: errors,
        error: redact(error instanceof Error ? (error.stack ?? error.message) : String(error)),
      },
      null,
      2,
    ),
  );
  process.stderr.write(`AV10 Chromium falhou em ${step}; consulte o artefato local.\n`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
}
