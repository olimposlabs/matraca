import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import type { HTTPMethods } from 'fastify';
import type { MarketplaceSlotsView } from '../server/marketplace-calendar-contract.js';
import type { MaterialCommandResult } from '../server/marketplace-material-contract.js';
import type { CheckoutPreview, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { MarketplaceProgramCommandResult, MarketplaceProgramView } from '../server/marketplace-program-contract.js';
import type { MarketplaceProgramMeetingView } from '../server/marketplace-program-meetings-contract.js';
import type { MarketplaceProposal, ProposalPreview } from '../server/marketplace-proposals.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import { newOfferDraft, type OfferDraft } from '../server/mentor-offer-schema.js';
import type { OfferPreview, OwnOffer } from '../server/mentor-offers.js';
import type { MentorProfileView, ProfessionalProfile } from '../server/mentor-profiles.js';
import { createPasswordFixture, passwordHeaders, testPassword, type PasswordUser } from '../tests/password-identity-fixture.js';

const port = 3031, host = 'av03-matraca.localhost', backoffice = 'av03-backoffice.localhost';
const base = 'http://' + host + ':' + port;
const timeZone = 'America/Sao_Paulo';
const orders = '/api/marketplace/me/orders';
const artifact = resolve('.data/av13-development-program-results.json');
const previousPort = process.env.APP_PUBLIC_PORT;
const checks: string[] = [];
const pageErrors: string[] = [];
const civilFormatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const scrub = (value: string) => value.replaceAll(testPassword, '[REDACTED]').replace(/[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
let fixture: Awaited<ReturnType<typeof createPasswordFixture>> | undefined;
let browser: Browser | undefined;
let offsetMs = 0;
let step = 'Preparação sintética';

const orderPath = (order: MarketplaceOrder) => '/api/marketplace/orders/' + order.id;
const programPath = (order: MarketplaceOrder) => orderPath(order) + '/program';
const meetingPath = (order: MarketplaceOrder, number: number) => programPath(order) + '/meetings/' + number;
function civilDate(at: Date, addDays: number) {
  const parts = civilFormatter.formatToParts(at);
  const local = ['year', 'month', 'day'].map(key => parts.find(part => part.type === key)?.value).join('-');
  const date = new Date(local + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + addDays);
  return date.toISOString().slice(0, 10);
}

try {
  process.env.APP_PUBLIC_PORT = String(port);
  fixture = await createPasswordFixture({
    host, marketplaceClockFixture: { offsetMs: () => offsetMs },
  });
  const { app, db, org, storage, root } = fixture;
  const central = await fixture.tenant('backoffice', backoffice);
  const customer = await fixture.seedUser({ password: testPassword });
  const outsider = await fixture.seedUser({ password: testPassword });
  const mentor = await fixture.seedUser({ password: testPassword, roles: ['mentor'] });
  const operator = await fixture.seedUser({ org: central, roles: ['operator'] });
  const session = new Map<string, string>();
  for (const user of [customer, mentor, outsider, operator]) session.set(user.userId, await fixture.seedSession(user));

  async function call(user: PasswordUser, path: string, method: HTTPMethods = 'GET', payload?: object, status = 200) {
    const response = await app.inject({ method, url: path, headers: passwordHeaders(user, session.get(user.userId)), payload });
    if (response.statusCode !== status) assert.equal(response.statusCode, status, method + ' ' + path + ' ' + scrub(response.body));
    return response;
  }
  const mentorLabel = 'Mentor de programa AV13';
  const profilePath = '/api/marketplace/me/mentor-profile';
  const professional: ProfessionalProfile = {
    displayName: mentorLabel, bio: 'Ajudo pessoas a praticar apresentações ao longo de um programa com tarefas e acompanhamento.',
    specialties: ['Apresentações'], languages: ['Português'], declaredExperience: 'Experiência sintética.',
    formats: ['online', 'in_person'], serviceCapabilities: ['development_mentoring', 'private_lesson'],
  };
  await db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [org.orgId, mentor.userId]);
  const profile = (await call(mentor, profilePath, 'PUT', {
    expectedRevision: 0, draft: professional, avatarAssetId: null, proofAssetIds: [],
  })).json<MentorProfileView>();
  const submitted = (await call(mentor, profilePath + '/submit', 'POST', {
    expectedRevision: profile.profile.revision, expectedApplicationRevision: profile.application.revision,
  })).json<MentorProfileView>();
  await call(operator, '/api/backoffice/marketplace/mentor-profiles/' + mentor.userId + '/decisions', 'POST', {
    expectedRevision: submitted.profile.revision, expectedApplicationRevision: submitted.application.revision,
    action: 'approve', reason: 'Aprovação para roteiro local de mentoria.',
  });

  const draft: OfferDraft = {
    ...newOfferDraft('development_mentoring'), serviceType: 'development_mentoring', title: 'Mentoria de apresentação em uma semana',
    description: 'Programa individual para praticar uma abertura de apresentação e revisar seus resultados com o mentor.',
    objectives: ['Praticar uma abertura de apresentação'], included: ['Dois encontros, um check-in e revisão final'],
    requiredInputs: ['Uma situação para praticar'], format: 'online', language: 'Português', priceCents: 38000, capacity: 5,
    details: { durationWeeks: 1, meetingCount: 2, meetingMinutes: 50, checkInsPerWeek: 1, responseBusinessDays: 2 },
  };
  async function publish(value: OfferDraft) {
    const { offer } = (await call(mentor, '/api/marketplace/me/offers', 'POST', {
      clientKey: randomUUID(), draft: value,
    }, 201)).json<{ offer: OwnOffer }>();
    const path = '/api/marketplace/me/offers/' + offer.id;
    const preview = (await call(mentor, path + '/preview')).json<OfferPreview>();
    await call(mentor, path + '/publish', 'POST', { expectedRevision: offer.revision, policyVersion: preview.policyVersion });
    return offer;
  }
  const offer = await publish(draft);
  const lesson = await publish({
    ...draft, serviceType: 'private_lesson', title: 'Aula individual para apresentação',
    details: { durationMinutes: 50, sessionCount: 1, recordingIncluded: false },
  });
  const now = (await db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
  const dates = [2, 3, 4].map(days => civilDate(now, days));
  const [firstDate, secondDate, thirdDate] = dates;
  const weekly = dates.map(date => ({
    weekday: new Date(date + 'T12:00:00Z').getUTCDay() || 7, startMinute: 540, endMinute: 900,
  }));
  await call(mentor, '/api/marketplace/me/calendar', 'PUT', {
    expectedRevision: 0, timeZone, weekly, exceptions: [], minNoticeMinutes: 60, bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
  });
  const capability = (await call(customer, '/api/marketplace/capabilities')).json().services;
  assert.deepEqual(capability, { private_lesson: true, human_review: true, development_mentoring: true });

  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({
    channel: 'chromium', headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1'],
  });
  async function action(page: Page, path: string, method: HTTPMethods, label: string, status = 200) {
    step = method + ' ' + path + ' · ' + label;
    const [response] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === method),
      page.getByRole('button', { name: label, exact: true }).click(),
    ]);
    if (response.status() !== status) {
      const body = await response.text().catch(() => '');
      assert.equal(response.status(), status, method + ' ' + path + ' ' + scrub(body));
    }
    return response;
  }
  async function signIn(user: PasswordUser, destination: string) {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.on('pageerror', cause => pageErrors.push(scrub(cause.message)));
    page.setDefaultTimeout(15000);
    await page.goto(base + '/login');
    await page.getByLabel('Seu e-mail', { exact: true }).fill(user.email);
    await page.getByLabel('Sua senha', { exact: true }).fill(testPassword);
    await action(page, '/api/auth/login', 'POST', 'Entrar');
    await expect(page).toHaveURL(base + destination);
    return page;
  }
  const client = await signIn(customer, '/app/today');
  const adviser = await signIn(mentor, '/mentor');
  const programRegion = (page: Page) => page.getByRole('region', { name: 'Programa de desenvolvimento' });
  const meetingRegion = (page: Page) => page.getByRole('region', { name: 'Encontros da mentoria' });
  const itemTitle = ['Apresentar uma abertura em voz alta', 'Ensaiar uma abertura de trinta segundos'];
  async function chooseSlot(page: Page, day: string) {
    await page.getByLabel('Dia do encontro', { exact: true }).selectOption(day);
    const choice = page.locator('.booking-slot-option').first();
    const startsAt = await choice.locator('time').first().getAttribute('datetime');
    assert.ok(startsAt);
    await choice.getByRole('radio').check();
    return startsAt;
  }
  async function checkout(day: string, source: MarketplaceOrder['source']['kind']) {
    await client.getByRole('link', { name: 'Revisar contratação', exact: true }).click();
    await expect(client.getByRole('group', { name: 'Escolha o horário do primeiro encontro' })).toBeVisible();
    await expect(client.getByRole('button', { name: 'Criar pedido simulado', exact: true })).toBeDisabled();
    const quoted = client.waitForResponse(response =>
      new URL(response.url()).pathname === orders + '/preview' && !!response.request().postDataJSON()?.startsAt);
    const startsAt = await chooseSlot(client, day);
    const response = await quoted;
    assert.equal(response.status(), 200);
    const preview = await response.json() as CheckoutPreview;
    assert.equal(preview.bookingSlot?.startsAt, startsAt);
    assert.equal(preview.programWindow?.startsAt, startsAt);
    assert.equal(Date.parse(preview.programWindow!.endsAt) - Date.parse(startsAt), 7 * 24 * 60 * 60_000);
    await expect(client.getByRole('heading', { name: 'Período da mentoria', exact: true })).toBeVisible();
    await expect(client.locator('.offer-document')).toContainText(/24 horas/u);
    await client.getByLabel('Conferi o mentor, o escopo, o valor e as condições desta versão', { exact: true }).check();
    const created = await action(client, orders, 'POST', 'Criar pedido simulado', 201);
    const pending = (await created.json()).order as MarketplaceOrder;
    assert.equal(pending.source.kind, source);
    assert.equal(pending.booking?.startsAt, startsAt);
    assert.equal(pending.booking?.status, 'held');
    const lessonSource = { kind: 'offer', offerId: lesson.id, offerVersion: 1 };
    const alternative = (await call(outsider, orders + '/slots', 'POST', {
      source: lessonSource, from: day, days: 1,
    })).json<MarketplaceSlotsView>();
    assert.ok(alternative.slots.length > 0);
    assert.ok(!alternative.slots.some(slot => slot.startsAt === startsAt));
    const payment = await action(client, orderPath(pending) + '/simulate-payment', 'POST', 'Simular pagamento');
    const paid = (await payment.json()).order as MarketplaceOrder;
    assert.equal(paid.booking?.status, 'confirmed');
    assert.equal(paid.paymentStatus, 'approved');
    await expect(programRegion(client)).toContainText('Mentoria confirmada.');
    await adviser.goto(base + '/mentor/services/' + paid.id);
    await expect(programRegion(adviser)).toContainText('Mentoria confirmada.');
    return paid;
  }
  async function publishPlan(order: MarketplaceOrder, revised = false, checkInterruption = false) {
    step = revised ? 'Editar a segunda versão do plano' : 'Registrar o diagnóstico e a primeira versão';
    await adviser.getByRole('button', {
      name: revised ? 'Preparar nova versão do plano' : 'Registrar diagnóstico e plano', exact: true,
    }).click();
    const diagnosis = revised ? 'A abertura evoluiu. A próxima prática dará atenção à pausa.'
      : 'Uma abertura curta vai ajudar a organizar a fala.';
    const editor = adviser.getByRole('textbox', { name: 'Diagnóstico', exact: true });
    await editor.fill(diagnosis);
    if (!revised) {
      await adviser.getByLabel('Título do marco', { exact: true }).fill(itemTitle[0]);
      await adviser.getByLabel('Título da tarefa', { exact: true }).fill(itemTitle[1]);
    }
    if (checkInterruption) {
      step = 'Preservar o diagnóstico digitado durante indisponibilidade temporária';
      const url = base + programPath(order);
      await adviser.route(url, route => route.request().method() === 'GET'
        ? route.fulfill({ status: 503, json: { message: 'Falha temporária sintética.' } })
        : route.continue());
      const failed = adviser.waitForResponse(result => result.url() === url && result.status() === 503);
      const update = adviser.getByRole('button', { name: 'Atualizar mentoria', exact: true });
      const submit = adviser.getByRole('button', { name: 'Publicar versão do plano', exact: true });
      await update.click();
      await failed;
      await expect(editor).toHaveValue(diagnosis);
      await expect(submit).toBeDisabled();
      await adviser.unroute(url);
      await update.click();
      await expect(submit).toBeEnabled();
      await expect(editor).toHaveValue(diagnosis);
      checks.push('temporary_read_failure_preserves_draft_and_requires_revalidation');
    }
    const response = await action(adviser, programPath(order) + '/plan', 'POST', 'Publicar versão do plano', 201);
    return (await response.json() as MarketplaceProgramCommandResult).program;
  }
  async function recordProgress(order: MarketplaceOrder, index: number) {
    const item = client.getByRole('listitem').filter({ has: client.getByText(itemTitle[index], { exact: true }) });
    await item.getByText('Atualizar progresso', { exact: true }).click();
    await item.getByLabel('Situação do item', { exact: true }).selectOption('completed');
    await item.getByLabel('Seu relato de progresso', { exact: true }).fill('Concluí a prática e observei a minha primeira pausa.');
    await action(client, programPath(order) + '/progress', 'POST', 'Salvar progresso');
    await expect(item.locator('strong').filter({ hasText: /^Concluído$/u })).toBeVisible();
    await item.getByText('Atualizar progresso', { exact: true }).click();
  }
  async function selectMeeting(page: Page, number: number) {
    await page.getByLabel('Escolha um encontro', { exact: true }).selectOption(String(number));
    await expect(meetingRegion(page).getByRole('heading', { name: 'Encontro ' + number, exact: true })).toBeVisible();
  }
  async function setSecondMeeting(order: MarketplaceOrder, reschedule: boolean) {
    await selectMeeting(client, 2);
    await client.getByRole('button', { name: 'Agendar encontro', exact: true }).click();
    await chooseSlot(client, secondDate);
    const scheduled = await action(client, meetingPath(order, 2) + '/booking', 'POST', 'Confirmar horário do encontro', 201);
    const current = await scheduled.json() as MarketplaceProgramMeetingView;
    assert.equal(current.booking?.meetingNumber, 2);
    assert.equal(current.booking?.status, 'confirmed');
    if (!reschedule) return current.booking;
    await client.getByRole('button', { name: 'Propor novo horário', exact: true }).click();
    const alternative = await chooseSlot(client, thirdDate);
    const proposed = await action(client, meetingPath(order, 2) + '/reschedule', 'POST', 'Enviar proposta de horário');
    const proposal = await proposed.json() as MarketplaceProgramMeetingView;
    assert.equal(proposal.booking?.id, current.booking.id);
    assert.equal(proposal.pendingReschedule?.startsAt, alternative);
    await expect(meetingRegion(client)).toContainText('O horário atual continua confirmado até o aceite.');
    await selectMeeting(adviser, 2);
    const accepted = await action(adviser, meetingPath(order, 2) + '/reschedule/' + proposal.pendingReschedule!.id + '/accept',
      'POST', 'Aceitar novo horário');
    const rematched = await accepted.json() as MarketplaceProgramMeetingView;
    assert.equal(rematched.booking?.startsAt, alternative);
    assert.notEqual(rematched.booking?.id, current.booking.id);
    assert.ok(rematched.booking);
    return rematched.booking;
  }
  async function setVenue(order: MarketplaceOrder, inPerson: boolean) {
    await selectMeeting(adviser, 1);
    const destination = inPerson ? 'Sala AV13 em endereço sintético.' : 'https://example.test/encontro-mentoria-av13';
    await adviser.getByLabel(inPerson ? 'Local do encontro' : 'Link HTTPS do encontro', { exact: true }).fill(destination);
    await action(adviser, meetingPath(order, 1) + '/venue', 'PUT', 'Salvar dados do encontro');
    await selectMeeting(client, 1);
    await client.getByRole('button', { name: 'Atualizar encontro', exact: true }).click();
    if (inPerson) await expect(meetingRegion(client)).toContainText(destination);
    else await expect(client.getByRole('link', { name: 'Abrir link privado do encontro' })).toHaveAttribute('href', destination);
    await call(outsider, meetingPath(order, 1) + '/booking', 'GET', undefined, 404);
    const admin = await call(operator, '/api/backoffice/marketplace/orders/' + order.id);
    assert.ok(!admin.body.includes(destination));
    assert.ok(!admin.body.includes(itemTitle[0]));
  }
  function advanceAfter(at: string) {
    offsetMs = Date.parse(at) - Date.now() + 60_000;
  }
  async function recordPresence(order: MarketplaceOrder, number: number, endsAt: string) {
    advanceAfter(endsAt);
    await Promise.all([client.reload(), adviser.reload()]);
    await Promise.all([selectMeeting(client, number), selectMeeting(adviser, number)]);
    await client.getByRole('radio', { name: 'O encontro aconteceu', exact: true }).check();
    await action(client, meetingPath(order, number) + '/attendance', 'POST', 'Registrar declaração');
    await adviser.getByRole('button', { name: 'Atualizar encontro', exact: true }).click();
    await expect(meetingRegion(adviser)).toContainText('Confirmou a realização');
    await adviser.getByRole('radio', { name: 'O encontro aconteceu', exact: true }).check();
    await action(adviser, meetingPath(order, number) + '/attendance', 'POST', 'Registrar declaração');
    await expect(meetingRegion(adviser)).toContainText('Encontro realizado.');
  }

  async function evidenceFor(order: MarketplaceOrder) {
    const file = join(root, 'pratica-av13.wav');
    execFileSync(ffmpeg.path, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
      'sine=frequency=440:sample_rate=16000', '-t', '5', file]);
    const media = await readFile(file), recordingId = randomUUID(), storageKey = 'recordings/' + recordingId;
    await storage.put(storageKey, Readable.from(media));
    await db.query("INSERT INTO recordings(id,org_id,student_id,object_key,filename,mime_type,byte_length,duration_us,has_audio,has_video,container,probe,objective,purpose,scenario,maximum_seconds,source) VALUES($1,$2,$3,$4,'Prática AV13.wav','audio/wav',$5,5000000,true,false,'wav','{}','Praticar a abertura','free','one_on_one',300,'upload')",
      [recordingId, org.orgId, customer.userId, storageKey, media.length]);
    const path = orderPath(order) + '/materials';
    await client.getByRole('button', { name: 'Escolher gravação', exact: true }).click();
    await client.getByRole('radio', { name: new RegExp('referência ' + recordingId.slice(0, 8) + '$', 'u') }).check();
    await action(client, path + '/preview', 'POST', 'Conferir autorização');
    await client.getByLabel('Autorizo este mentor a acessar esta gravação para este pedido e até o prazo informado', { exact: true }).check();
    const result = await action(client, path + '/grants', 'POST', 'Autorizar gravação', 201);
    const grant = (await result.json() as MaterialCommandResult).materials.grants.find(item => item.kind === 'recording');
    assert.ok(grant?.resource?.kind === 'recording');
    return { id: grant.id, url: grant.resource.mediaUrl };
  }
  async function checkIn(order: MarketplaceOrder, withMedia: boolean) {
    const path = programPath(order);
    const message = 'Minha abertura ficou mais curta e quero praticar as pausas.';
    const evidence = withMedia ? await evidenceFor(order) : null;
    await client.getByLabel('Sua mensagem ao mentor', { exact: true }).fill(message);
    if (evidence) {
      await client.getByRole('button', { name: 'Selecionar evidência compartilhada', exact: true }).click();
      await client.getByLabel('Evidência opcional', { exact: true }).selectOption(evidence.id);
    }
    const submitted = await action(client, path + '/check-ins', 'POST', 'Enviar check-in', 201);
    const view = (await submitted.json() as MarketplaceProgramCommandResult).program;
    const sent = view.checkIns[0];
    assert.equal(sent.message, message);
    assert.equal(sent.evidence.state, evidence ? 'available' : 'none');
    assert.equal(view.checkInsRemaining, 0);
    assert.ok(Date.parse(sent.responseDueAt) > Date.parse(sent.submittedAt));
    await adviser.getByRole('button', { name: 'Atualizar mentoria', exact: true }).click();
    await expect(adviser.getByText(message, { exact: true })).toBeVisible();
    if (evidence) {
      await expect(adviser.getByRole('link', { name: 'Consultar evidência nos materiais deste serviço' })).toBeVisible();
      const live = await adviser.request.get(base + evidence.url, { headers: { Range: 'bytes=0-15' } });
      assert.equal(live.status(), 206);
      await client.getByRole('button', { name: 'Revogar acesso à gravação', exact: true }).click();
      await action(client, orderPath(order) + '/materials/' + evidence.id + '/revoke', 'POST', 'Confirmar revogação da gravação');
      await adviser.getByRole('button', { name: 'Atualizar mentoria', exact: true }).click();
      await expect(adviser.getByText(/Evidência compartilhada indisponível/u)).toBeVisible();
      assert.equal((await adviser.request.get(base + evidence.url)).status(), 403);
      checks.push('proposal_media_uses_explicit_grant_and_revocation_preserves_text');
    }
    await adviser.getByLabel('Resposta do mentor', { exact: true }).fill('Inclua uma pausa curta antes de introduzir a ideia principal.');
    await action(adviser, path + '/check-ins/' + sent.id + '/reply', 'POST', 'Responder check-in');
    await client.getByRole('button', { name: 'Atualizar mentoria', exact: true }).click();
    await expect(client.getByText('Inclua uma pausa curta antes de introduzir a ideia principal.', { exact: true })).toBeVisible();
  }
  async function completeProgram(order: MarketplaceOrder, proposal: boolean) {
    const initial = await publishPlan(order, false, !proposal);
    assert.equal(initial.plan?.version, 1);
    assert.equal(initial.plan?.authorLabel, mentorLabel);
    await client.getByRole('button', { name: 'Atualizar mentoria', exact: true }).click();
    await expect(client.getByText('Plano versão 1', { exact: true })).toBeVisible();
    await recordProgress(order, 0);
    if (!proposal) {
      await adviser.getByRole('button', { name: 'Atualizar mentoria', exact: true }).click();
      await expect(adviser.getByText('Concluí a prática e observei a minha primeira pausa.', { exact: true })).toBeVisible();
      const revised = await publishPlan(order, true);
      assert.equal(revised.plan?.version, 2);
      assert.equal(revised.progress[0].itemId, revised.plan?.items[0].id);
      await client.getByRole('button', { name: 'Atualizar mentoria', exact: true }).click();
      await expect(client.getByText('Plano versão 2', { exact: true })).toBeVisible();
      await client.getByText('Ver versões anteriores do plano', { exact: true }).click();
      await expect(client.getByText('Plano versão 1', { exact: true })).toBeVisible();
      await client.getByText('Ver versões anteriores do plano', { exact: true }).click();
      checks.push('signed_plan_versions_preserve_client_progress');
    }
    await recordProgress(order, 1);
    const second = await setSecondMeeting(order, proposal);
    await setVenue(order, proposal);
    await expect(adviser.getByRole('button', { name: 'Entregar revisão final', exact: true })).toHaveCount(0);
    await recordPresence(order, 1, order.booking!.endsAt);
    await checkIn(order, proposal);
    await recordPresence(order, 2, second.endsAt);
    assert.ok(initial.activityEndsAt && initial.closesAt);
    advanceAfter(initial.activityEndsAt);
    await Promise.all([client.reload(), adviser.reload()]);
    await expect(programRegion(adviser)).toContainText('Atividades encerradas. Etapa de revisão final.');
    await adviser.getByLabel('Resumo da mentoria', { exact: true }).fill('O plano foi concluído com duas práticas e os encontros combinados.');
    await adviser.getByLabel('Próximo passo', { exact: true }).fill('Gravar uma nova abertura e observar o ritmo antes da apresentação.');
    await action(adviser, programPath(order) + '/final', 'POST', 'Entregar revisão final', 201);
    await expect(adviser.getByRole('button', { name: 'Aceitar revisão final', exact: true })).toHaveCount(0);
    if (proposal) {
      advanceAfter(initial.closesAt);
      await client.reload();
    } else {
      await client.getByRole('button', { name: 'Atualizar mentoria', exact: true }).click();
    }
    await expect(programRegion(client)).toContainText('Gravar uma nova abertura');
    const accepted = await action(client, programPath(order) + '/accept', 'POST', 'Aceitar revisão final');
    assert.equal(accepted.request().postDataJSON().expectedFinalVersion, 1);
    await expect(programRegion(client)).toContainText('Revisão final aceita.');
    await expect(client.getByRole('button', { name: 'Enviar check-in', exact: true })).toHaveCount(0);
    if (proposal) checks.push('delivered_review_can_be_accepted_after_response_window');
    checks.push(proposal ? 'proposal_full_program_with_bilateral_reschedule_and_acceptance'
      : 'offer_full_program_with_check_in_and_acceptance_without_ai');
    offsetMs = 0;
  }

  step = 'Checkout por oferta e concorrência com a agenda de aulas';
  await client.goto(base + '/offers/' + offer.id);
  const direct = await checkout(firstDate, 'offer');
  checks.push('checkout_pins_first_meeting_program_window_and_blocks_overlapping_lesson');
  await completeProgram(direct, false);

  step = 'Criar proposta presencial selecionada';
  const requestPath = '/api/marketplace/me/requests';
  const created = (await call(customer, requestPath, 'POST', { clientKey: randomUUID(), draft: {
    ...newRequestDraft('development_mentoring'), title: 'Mentoria para praticar uma apresentação',
    objective: 'Quero melhorar a abertura de uma apresentação e praticar por uma semana.',
    language: 'Português', format: 'in_person', availability: [{ weekday: new Date(firstDate + 'T12:00:00Z').getUTCDay(), period: 'morning' }],
  } }, 201)).json<OwnRequest>();
  const selectedRequest = (await call(customer, requestPath + '/' + created.id + '/publish', 'POST', {
    expectedRevision: created.revision, previewConfirmed: true,
  })).json<OwnRequest>();
  const proposalPath = '/api/marketplace/requests/' + selectedRequest.id + '/proposals';
  const proposalInput = {
    draft: { ...draft, format: 'in_person' }, expectedRequestVersion: selectedRequest.published!.version, validForHours: 12,
  };
  const proposed = (await call(mentor, proposalPath + '/preview', 'POST', proposalInput)).json<ProposalPreview>();
  const { proposal } = (await call(mentor, proposalPath, 'POST', {
    ...proposalInput, clientKey: randomUUID(), policyVersion: proposed.policyVersion,
  }, 201)).json<{ proposal: MarketplaceProposal }>();
  await call(customer, requestPath + '/' + selectedRequest.id + '/select', 'POST', {
    clientKey: randomUUID(), expectedRequestRevision: selectedRequest.revision, proposalId: proposal.id,
    expectedProposalRevision: proposal.revision, proposalVersion: proposal.version,
  });
  await client.goto(base + '/app/proposals/' + proposal.id);
  const viaProposal = await checkout(firstDate, 'selection');
  await completeProgram(viaProposal, true);
  checks.push('private_meeting_destinations_opaque_to_outsider_and_backoffice');

  step = 'Histórico aceito após o fim do programa e tela estreita';
  const completed = (await call(customer, programPath(viaProposal))).json<MarketplaceProgramView>();
  assert.ok(completed.closesAt && completed.acceptedAt);
  advanceAfter(completed.closesAt);
  await client.setViewportSize({ width: 390, height: 844 });
  await client.reload();
  await expect(programRegion(client)).toContainText('Revisão final aceita.');
  await expect(client.getByRole('button', { name: 'Enviar check-in', exact: true })).toHaveCount(0);
  await expect(client.getByRole('link', { name: 'Consultar novas ofertas de mentoria' })).toHaveAttribute('href', '/offers?service=development_mentoring');
  assert.ok(await client.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert.deepEqual(pageErrors, []);
  checks.push('finished_program_read_only_history_and_mobile_without_overflow');
  await mkdir(resolve('.data'), { recursive: true });
  await client.screenshot({ path: resolve('.data/av13-development-program-mobile.png'), fullPage: true });
  await writeFile(artifact, JSON.stringify({
    ok: true, phase: 'AV13', head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    recordedAt: new Date().toISOString(), syntheticOnly: true, checkoutFixture: false, pageErrors, checks,
  }, null, 2));
  process.stdout.write('AV13 Chromium: ' + checks.length + ' critérios de mentoria passaram.\n');
} catch (error) {
  await mkdir(resolve('.data'), { recursive: true });
  await writeFile(artifact, JSON.stringify({
    ok: false, phase: 'AV13', step, checkoutFixture: false, syntheticOnly: true, pageErrors, checks,
    error: scrub(error instanceof Error ? error.stack ?? error.message : String(error)),
  }, null, 2));
  process.stderr.write('AV13 Chromium falhou em ' + step + '. Consulte o artefato local.\n');
  process.exitCode = 1;
} finally {
  await browser?.close();
  await fixture?.close();
  if (previousPort === undefined) delete process.env.APP_PUBLIC_PORT;
  else process.env.APP_PUBLIC_PORT = previousPort;
}
