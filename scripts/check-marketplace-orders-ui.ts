import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import type { FastifyInstance, HTTPMethods } from 'fastify';
import { createApp } from '../server/app.js';
import { newOfferDraft, type OfferDraft } from '../server/mentor-offer-schema.js';
import type { OwnOffer, OfferPreview } from '../server/mentor-offers.js';
import type { MentorProfileView, ProfessionalProfile } from '../server/mentor-profiles.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import type { MarketplaceProposal, ProposalPreview } from '../server/marketplace-proposals.js';
import type {
  CheckoutSource,
  CheckoutPreview,
  MarketplaceOrder,
  MarketplacePaymentOutcome,
} from '../server/marketplace-order-contract.js';
import {
  createPasswordFixture,
  passwordHeaders,
  testPassword,
  type PasswordUser,
} from '../tests/password-identity-fixture.js';

const port = 3027,
  base = `http://av03-matraca.localhost:${port}`;
const own = '/api/marketplace/me/orders',
  orders = '/api/marketplace/orders';
const artifact = resolve('.data/av09-marketplace-orders-results.json');
const previousPort = process.env.APP_PUBLIC_PORT;
const outcomes = new Map<string, MarketplacePaymentOutcome>();
let hold: { orderId: string; entered: () => void; wait: Promise<void>; release: () => void } | undefined;
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined;
let browser: Browser | undefined, normal: FastifyInstance | undefined;
let step = 'preparação';
const errors: string[] = [],
  checks: string[] = [];
const redact = (value: string) =>
  value.replaceAll(testPassword, '[REDACTED]').replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
const sourcePath = (source: CheckoutSource) =>
  `/app/service-checkout?${new URLSearchParams(Object.entries(source).map(([key, value]) => [key, String(value)]))}`;
try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({
    host: 'av03-matraca.localhost',
    marketplaceCheckoutFixture: {
      services: ['human_review'],
      async paymentOutcome({ orderId }) {
        if (hold?.orderId === orderId) {
          const current = hold;
          current.entered();
          await current.wait;
        }
        return outcomes.get(orderId) ?? 'approved';
      },
    },
  });
  const { app, db, org } = fixture;
  const central = await fixture.tenant('backoffice', 'av03-backoffice.localhost');
  const client = await fixture.seedUser({ name: 'Cliente privado AV09', password: testPassword });
  const mentor = await fixture.seedUser({
    name: 'Conta privada mentor AV09',
    roles: ['mentor'],
    password: testPassword,
  });
  const outsider = await fixture.seedUser({ password: testPassword });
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
    displayName: 'Mentor público AV09',
    bio: 'Ajudo pessoas a preparar apresentações com clareza e um próximo passo observável.',
    specialties: ['Apresentações'],
    languages: ['Português'],
    declaredExperience: 'Experiência sintética declarada.',
    formats: ['online'],
    serviceCapabilities: ['private_lesson', 'human_review', 'development_mentoring'],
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
    reason: 'Aprovação sintética AV09.',
  });
  function complete(service: 'human_review' | 'development_mentoring' = 'human_review'): OfferDraft {
    return {
      ...newOfferDraft(service),
      title: `Serviço sintético ${service}`,
      description: 'Um serviço com escopo definido para praticar a clareza de uma apresentação.',
      objectives: ['Explicar uma ideia'],
      included: ['Entrega descrita no escopo'],
      requiredInputs: ['Objetivo da prática'],
      language: 'Português',
      priceCents: 10005,
      capacity: 3,
    };
  }
  async function publishOffer(service: 'human_review' | 'development_mentoring') {
    const offer = (
      await call(
        mentor,
        '/api/marketplace/me/offers',
        'POST',
        { clientKey: randomUUID(), draft: complete(service) },
        201,
      )
    ).json<{ offer: OwnOffer }>().offer;
    const preview = (
      await call(mentor, `/api/marketplace/me/offers/${offer.id}/preview`)
    ).json<OfferPreview>();
    return (
      await call(mentor, `/api/marketplace/me/offers/${offer.id}/publish`, 'POST', {
        expectedRevision: offer.revision,
        policyVersion: preview.policyVersion,
      })
    ).json<{ offer: OwnOffer }>().offer;
  }
  let offer = await publishOffer('human_review');
  const programOffer = await publishOffer('development_mentoring');
  let source: CheckoutSource = { kind: 'offer', offerId: offer.id, offerVersion: offer.published!.version };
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
  step = 'app normal exige gravação elegível antes da contratação';
  normal = await createApp({ databaseUrl: fixture.databaseUrl, storageRoot: fixture.storage.root });
  await normal.listen({ host: '127.0.0.1', port });
  const normalPage = await newPage();
  await login(normalPage, client, '/app/today');
  await normalPage.goto(`${base}/offers/${offer.id}`);
  await expect(normalPage.getByRole('heading', { name: offer.draft.title, exact: true })).toBeVisible();
  await expect(normalPage.getByRole('link', { name: 'Revisar contratação', exact: true })).toBeVisible();
  const closedPreview = normalPage.waitForResponse((r) => new URL(r.url()).pathname === `${own}/preview`);
  await normalPage.goto(`${base}${sourcePath(source)}`);
  assert.equal((await closedPreview).status(), 409);
  await expect(normalPage.getByRole('button', { name: 'Criar pedido simulado', exact: true })).toHaveCount(0);
  await expect(normalPage.getByRole('link', { name: 'Preparar uma gravação', exact: true })).toHaveAttribute(
    'href',
    '/app/recordings',
  );
  await normalPage.context().close();
  await normal.close();
  normal = undefined;
  checks.push('normal_checkout_requires_eligible_recording');
  await app.listen({ host: '127.0.0.1', port });
  const page = await newPage(),
    mentorPage = await newPage(),
    office = await newPage();
  await login(page, client, '/app/today');
  await login(mentorPage, mentor, '/mentor');
  await login(office, operator, '/backoffice');
  const financialBefore = (
    await db.query(
      'SELECT (SELECT count(*)::int FROM wallet_entries) AS wallet,(SELECT count(*)::int FROM commerce_orders) AS credits',
    )
  ).rows[0];
  const capabilities = (await call(client, '/api/marketplace/capabilities')).json();
  assert.deepEqual(capabilities.services, {
    private_lesson: true,
    human_review: true,
    development_mentoring: true,
  });
  assert.equal(capabilities.capabilities.accessClientMaterials, false);
  await page.goto(`${base}/offers/${programOffer.id}`);
  await expect(page.getByRole('heading', { name: programOffer.draft.title, exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Revisar contratação', exact: true })).toBeVisible();
  checks.push('configured_mentoring_available_to_customers');
  await mentorPage.goto(`${base}/offers/${offer.id}`);
  await expect(
    mentorPage.getByRole('link', { name: 'Ativar meu perfil de cliente', exact: true }),
  ).toHaveAttribute('href', '/account/profiles?enable=client');
  async function openCheckout(target: Page, value: CheckoutSource) {
    await target.goto(`${base}${sourcePath(value)}`);
    await expect(
      target.getByRole('heading', { name: 'Confira a contratação do serviço', exact: true }),
    ).toBeFocused();
    await expect(target.getByRole('button', { name: 'Criar pedido simulado', exact: true })).toBeDisabled();
    await target
      .getByLabel('Conferi o mentor, o escopo, o valor e as condições desta versão', { exact: true })
      .check();
  }
  async function createByApi(value = source) {
    const preview = (await call(client, `${own}/preview`, 'POST', { source: value })).json<CheckoutPreview>();
    return (
      await call(
        client,
        own,
        'POST',
        {
          source: value,
          previewFingerprint: preview.previewFingerprint,
          clientKey: randomUUID(),
          termsConfirmed: true,
        },
        201,
      )
    ).json<{ order: MarketplaceOrder }>().order;
  }
  async function readOrder(id: string) {
    return (await call(client, `${orders}/${id}`)).json<{ order: MarketplaceOrder }>().order;
  }
  async function cancel(target: Page, id: string, operational = false) {
    await target.getByRole('button', { name: 'Cancelar pedido de serviço', exact: true }).click();
    return (
      await (
        await action(
          target,
          `${operational ? '/api/backoffice/marketplace/orders' : orders}/${id}/cancel`,
          'Confirmar cancelamento do serviço',
        )
      ).json()
    ).order as MarketplaceOrder;
  }
  step = 'prévia, confirmação e replay após resposta perdida';
  await page.goto(`${base}/offers/${offer.id}`);
  await page.getByRole('link', { name: 'Revisar contratação', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Confira a contratação do serviço', exact: true }),
  ).toBeFocused();
  assert.equal((await db.query('SELECT count(*)::int AS n FROM marketplace_orders')).rows[0].n, 0);
  await expect(page.locator('main')).toContainText('Mentor público AV09');
  await expect(page.locator('.service-money')).toContainText('100,05');
  await expect(page.locator('.service-money')).toContainText('10,01');
  await expect(page.locator('.service-money')).toContainText('90,04');
  await expect(page.getByRole('button', { name: 'Criar pedido simulado', exact: true })).toBeDisabled();
  await page
    .getByLabel('Conferi o mentor, o escopo, o valor e as condições desta versão', { exact: true })
    .focus();
  await page.keyboard.press('Space');
  let lostOrder: MarketplaceOrder | undefined,
    originalClientKey = '';
  let intercepted = 0;
  await page.route(`**${own}`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const payload = route.request().postDataJSON() as { clientKey: string };
    if (++intercepted === 1) {
      originalClientKey = payload.clientKey;
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      lostOrder = (await response.json()).order as MarketplaceOrder;
      await route.abort('failed');
    } else {
      assert.equal(payload.clientKey, originalClientKey);
      await route.continue();
    }
  });
  await page.getByRole('button', { name: 'Criar pedido simulado', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  const created = (await (await action(page, own, 'Criar pedido simulado')).json()).order as MarketplaceOrder;
  assert.equal(created.id, lostOrder!.id);
  assert.equal(intercepted, 2);
  await page.unroute(`**${own}`);
  await expect(page).toHaveURL(`${base}/app/services/${created.id}`);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM marketplace_orders')).rows[0].n, 1);
  checks.push(
    'preview_without_order',
    'explicit_version_confirmation',
    'server_money_rounding',
    'create_response_loss_replays_same_order',
  );
  step = 'publicação posterior não altera o comprovante';
  offer = (
    await call(mentor, `/api/marketplace/me/offers/${offer.id}`, 'PUT', {
      expectedRevision: offer.revision,
      draft: { ...offer.draft, title: 'Nova versão pública do serviço', priceCents: 22222 },
    })
  ).json<{ offer: OwnOffer }>().offer;
  const publishPreview = (
    await call(mentor, `/api/marketplace/me/offers/${offer.id}/preview`)
  ).json<OfferPreview>();
  offer = (
    await call(mentor, `/api/marketplace/me/offers/${offer.id}/publish`, 'POST', {
      expectedRevision: offer.revision,
      policyVersion: publishPreview.policyVersion,
    })
  ).json<{ offer: OwnOffer }>().offer;
  source = { kind: 'offer', offerId: offer.id, offerVersion: offer.published!.version };
  await page.reload();
  await expect(
    page.getByRole('heading', { name: 'Serviço sintético human_review', exact: true }),
  ).toBeVisible();
  await expect(page.locator('.service-money')).toContainText('100,05');
  checks.push('immutable_commercial_and_financial_snapshot');
  step = 'pagamento com resposta perdida, replay e reembolso integral';
  const paymentPath = `${orders}/${created.id}/simulate-payment`;
  let paymentCalls = 0,
    eventId = '';
  await page.route(`**${paymentPath}`, async (route) => {
    const payload = route.request().postDataJSON() as { eventId: string };
    assert.deepEqual(Object.keys(payload), ['eventId']);
    if (++paymentCalls === 1) {
      eventId = payload.eventId;
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort('failed');
    } else {
      assert.equal(payload.eventId, eventId);
      await route.continue();
    }
  });
  await page.getByRole('button', { name: 'Simular pagamento', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  const paid = (await (await action(page, paymentPath, 'Simular pagamento')).json())
    .order as MarketplaceOrder;
  assert.equal(paid.status, 'awaiting_inputs');
  assert.equal(paid.paymentStatus, 'approved');
  await page.unroute(`**${paymentPath}`);
  await expect(page.getByRole('button', { name: 'Simular pagamento', exact: true })).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: /Compartilhar|Enviar insumos|Começar atendimento/u }),
  ).toHaveCount(0);
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS n FROM marketplace_money_entries WHERE order_id=$1 AND kind='capture'",
        [paid.id],
      )
    ).rows[0].n,
    1,
  );
  await mentorPage.goto(`${base}/mentor/services/${paid.id}`);
  await expect(mentorPage.getByRole('heading', { name: 'Pedido de serviço', exact: true })).toBeVisible();
  await expect(mentorPage.getByRole('button', { name: 'Simular pagamento', exact: true })).toHaveCount(0);
  await call(outsider, `${orders}/${paid.id}`, 'GET', undefined, 404);
  const refunded = await cancel(page, paid.id);
  assert.equal(refunded.paymentStatus, 'refunded');
  assert.equal(refunded.status, 'cancelled');
  const net = (
    await db.query(
      'SELECT sum(gross_delta_cents)::int AS gross,sum(commission_delta_cents)::int AS fee,sum(mentor_delta_cents)::int AS mentor FROM marketplace_money_entries WHERE order_id=$1',
      [paid.id],
    )
  ).rows[0];
  assert.deepEqual(net, { gross: 0, fee: 0, mentor: 0 });
  checks.push(
    'payment_response_loss_replays_one_capture',
    'paid_without_material_access',
    'participant_history_isolation',
    'full_refund_preserves_receipt',
  );
  step = 'seleção: duas abas, conversão e cancelamento sem reabrir pedido';
  let request = (
    await call(
      client,
      '/api/marketplace/me/requests',
      'POST',
      {
        clientKey: randomUUID(),
        draft: {
          ...newRequestDraft('human_review'),
          title: 'Avaliação da minha apresentação',
          objective: 'Quero uma avaliação humana sobre a clareza desta apresentação.',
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
  const proposalInput = {
    expectedRequestVersion: request.published!.version,
    draft: complete(),
    validForHours: 12,
  };
  const proposalPreview = (
    await call(mentor, `/api/marketplace/requests/${request.id}/proposals/preview`, 'POST', proposalInput)
  ).json<ProposalPreview>();
  const proposal = (
    await call(
      mentor,
      `/api/marketplace/requests/${request.id}/proposals`,
      'POST',
      { ...proposalInput, clientKey: randomUUID(), policyVersion: proposalPreview.policyVersion },
      201,
    )
  ).json<{ proposal: MarketplaceProposal }>().proposal;
  const selected = (
    await call(client, `/api/marketplace/me/requests/${request.id}/select`, 'POST', {
      clientKey: randomUUID(),
      expectedRequestRevision: request.revision,
      proposalId: proposal.id,
      expectedProposalRevision: proposal.revision,
      proposalVersion: proposal.version,
    })
  ).json();
  const selectionSource: CheckoutSource = {
    kind: 'selection',
    requestId: request.id,
    selectionId: selected.selection.id,
    proposalId: proposal.id,
    proposalVersion: proposal.version,
    requestRevision: selected.requestRevision,
  };
  await page.goto(`${base}/app/proposals/${proposal.id}`);
  await page.getByRole('link', { name: 'Revisar contratação', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Confira a contratação do serviço', exact: true }),
  ).toBeFocused();
  const second = await page.context().newPage();
  second.on('pageerror', (cause) => errors.push(redact(cause.message)));
  await openCheckout(second, selectionSource);
  await page
    .getByLabel('Conferi o mentor, o escopo, o valor e as condições desta versão', { exact: true })
    .check();
  const firstReply = page.waitForResponse(
    (r) => new URL(r.url()).pathname === own && r.request().method() === 'POST',
  );
  const secondReply = second.waitForResponse(
    (r) => new URL(r.url()).pathname === own && r.request().method() === 'POST',
  );
  await Promise.all(
    [page, second].map((p) => p.getByRole('button', { name: 'Criar pedido simulado', exact: true }).click()),
  );
  const replies = await Promise.all([firstReply, secondReply]);
  assert.equal(replies.filter((r) => r.status() === 201).length, 1);
  assert.ok(replies.every((r) => [200, 201, 409].includes(r.status())));
  const selectedOrder = (await replies.find((r) => r.status() === 201)!.json()).order as MarketplaceOrder;
  assert.equal(
    (
      await db.query('SELECT count(*)::int AS n FROM marketplace_orders WHERE selection_id=$1', [
        selected.selection.id,
      ])
    ).rows[0].n,
    1,
  );
  await second.close();
  await page.goto(`${base}/app/services/${selectedOrder.id}`);
  await action(page, `${orders}/${selectedOrder.id}/simulate-payment`, 'Simular pagamento');
  request = (await call(client, `/api/marketplace/me/requests/${request.id}`)).json<OwnRequest>();
  assert.equal(request.status, 'contracted');
  assert.equal(request.selection?.status, 'converted');
  await page.goto(`${base}/app/requests/${request.id}`);
  await expect(page.getByLabel('Título do pedido', { exact: true })).toBeDisabled();
  await page.goto(`${base}/app/proposals/${proposal.id}`);
  await expect(page.getByText('Seleção convertida em contratação', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Consultar pedido de serviço', exact: true }).click();
  await expect(page).toHaveURL(`${base}/app/services/${selectedOrder.id}`);
  await cancel(page, selectedOrder.id);
  assert.equal(
    (await call(client, `/api/marketplace/me/requests/${request.id}`)).json<OwnRequest>().status,
    'contracted',
  );
  checks.push(
    'selection_checkout_from_confirmed_proposal',
    'two_tabs_one_order_per_selection',
    'paid_selection_converts_demand',
    'paid_cancellation_does_not_reopen_demand',
  );
  step = 'aprovação tardia após cancelamento operacional';
  const late = await createByApi();
  let adapterEntered = false,
    release!: () => void;
  const entered = () => {
    adapterEntered = true;
  };
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  hold = { orderId: late.id, entered, wait, release };
  await page.goto(`${base}/app/services/${late.id}`);
  const lateResponse = page.waitForResponse(
    (r) => new URL(r.url()).pathname === `${orders}/${late.id}/simulate-payment`,
  );
  await page.getByRole('button', { name: 'Simular pagamento', exact: true }).click();
  await expect.poll(() => adapterEntered).toBe(true);
  await office.goto(`http://${central.host}:${port}/backoffice/marketplace/orders/${late.id}`);
  await cancel(office, late.id, true);
  release();
  assert.equal((await lateResponse).status(), 200);
  await expect(page.locator('main')).toContainText('Reembolsado na simulação');
  const lateFinal = await readOrder(late.id);
  assert.equal(lateFinal.status, 'cancelled');
  assert.equal(lateFinal.paymentStatus, 'refunded');
  hold = undefined;
  checks.push('operator_cancel_during_adapter_and_compensated_late_approval');
  step = 'pendência e recusa decididas somente pelo adaptador';
  const refused = await createByApi();
  outcomes.set(refused.id, 'pending');
  await page.goto(`${base}/app/services/${refused.id}`);
  await action(page, `${orders}/${refused.id}/simulate-payment`, 'Simular pagamento');
  await expect(page.getByRole('button', { name: 'Simular pagamento', exact: true })).toBeEnabled();
  outcomes.set(refused.id, 'declined');
  await action(page, `${orders}/${refused.id}/simulate-payment`, 'Simular pagamento');
  await expect(page.locator('main')).toContainText('O pagamento simulado foi recusado.');
  await expect(page.getByRole('button', { name: 'Simular pagamento', exact: true })).toHaveCount(0);
  checks.push('pending_and_declined_without_client_outcome_selector');
  step = 'históricos, móvel e comprovante após perda de papel';
  await mentorPage.goto(`${base}/mentor/services`);
  await expect(mentorPage.locator('.service-order-card')).toHaveCount(4);
  await office.goto(`http://${central.host}:${port}/backoffice/marketplace/orders`);
  await expect(office.locator('.service-order-card')).toHaveCount(4);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/app/services/${paid.id}`);
  await expect(
    page.getByRole('heading', { name: 'Valores congelados do serviço', exact: true }),
  ).toBeVisible();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await mkdir(resolve('.data'), { recursive: true });
  await page.screenshot({ path: resolve('.data/av09-services-mobile.png'), fullPage: true });
  await db.query("UPDATE users SET roles=ARRAY['teacher'] WHERE org_id=$1 AND id=$2", [
    org.orgId,
    client.userId,
  ]);
  await page.reload();
  await expect(page.locator('main')).toContainText('O comprovante numérico foi preservado');
  await expect(
    page.getByRole('heading', { name: 'Serviço sintético human_review', exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cancelar pedido de serviço', exact: true })).toHaveCount(0);
  await page.goto(`${base}/app/services`);
  await expect(page.locator('.service-order-card')).toHaveCount(4);
  await expect(page.getByRole('link', { name: 'Meus atendimentos', exact: true })).toBeVisible();
  checks.push('client_mentor_operator_histories', 'mobile_keyboard', 'receipt_only_after_role_loss');
  assert.deepEqual(
    (
      await db.query(
        'SELECT (SELECT count(*)::int FROM wallet_entries) AS wallet,(SELECT count(*)::int FROM commerce_orders) AS credits',
      )
    ).rows[0],
    financialBefore,
  );
  checks.push('no_ai_credit_or_credit_commerce_mutation');
  assert.deepEqual(errors, []);
  await writeFile(
    artifact,
    JSON.stringify(
      {
        ok: true,
        phase: 'AV09',
        recordedAt: new Date().toISOString(),
        head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        syntheticOnly: true,
        pageErrors: errors,
        screenshots: ['av09-services-mobile.png'],
        checks,
      },
      null,
      2,
    ),
  );
  process.stdout.write(
    `AV09 Chromium: ${checks.length} critérios de contratação e finanças simuladas passaram.\n`,
  );
} catch (error) {
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(
    artifact,
    JSON.stringify(
      {
        ok: false,
        phase: 'AV09',
        step,
        syntheticOnly: true,
        pageErrors: errors,
        error: redact(error instanceof Error ? (error.stack ?? error.message) : String(error)),
      },
      null,
      2,
    ),
  );
  process.stderr.write(`AV09 Chromium falhou em ${step}; consulte o artefato local.\n`);
  process.exitCode = 1;
} finally {
  hold?.release();
  await browser?.close();
  await normal?.close();
  await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
}
