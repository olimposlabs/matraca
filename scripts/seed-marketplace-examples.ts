import { createHash, randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import type { HTTPMethods } from 'fastify';
import { createApp } from '../server/app.js';
import { configuration, localPartnerDomainSuffix } from '../server/config.js';
import { requireRuntimeDatabase } from '../server/db-runtime.js';
import type { MarketplaceCalendarView, MarketplaceSlotsView } from '../server/marketplace-calendar-contract.js';
import type { CheckoutPreview, CheckoutSource, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { MarketplaceProposal, ProposalPreview } from '../server/marketplace-proposals.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import type { MarketplaceSelection } from '../server/marketplace-selection-state.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import { newOfferDraft, type OfferDraft, type OfferService } from '../server/mentor-offer-schema.js';
import type { OfferPreview, OwnOffer } from '../server/mentor-offers.js';
import type { MentorProfileView } from '../server/mentor-profiles.js';
import { grantInitialCreditInTransaction } from '../server/wallet.js';
import {
  marketplaceExampleEmails, marketplaceExamplesKey, type MarketplaceExamples, type MarketplaceExampleOrigin,
} from './marketplace-example-data.js';
import { sandboxCloseGuard } from './sandbox-billing.js';
import { seedId } from './seed-id.js';

const { values: { name }, positionals } = parseArgs({ options: { name: { type: 'string' } } });
if (!name || positionals.length) throw new Error('Informe o nome do sandbox dos exemplos do marketplace.');
const { databaseUrl, storageRoot } = configuration();
const scopeGuard = sandboxCloseGuard(name, { databaseUrl, storageRoot });
const domain = localPartnerDomainSuffix();
const orgId = seedId('matraca');
const operator = { userId: seedId('backoffice:operador@matraca.test'), orgId: seedId('backoffice'), host: `backoffice.${domain}` };
const person = (email: string, name: string, roles: string[]) =>
  ({ email, name, roles, userId: seedId(`matraca:${email}`), orgId, host: domain });
const people = {
  client: person(marketplaceExampleEmails.client, 'Cliente de demonstração', ['student']),
  mentor: person(marketplaceExampleEmails.mentor, 'Mentor de demonstração', ['mentor']),
  dual: person(marketplaceExampleEmails.dual, 'Conta dupla de demonstração', ['student', 'mentor']),
};
const mentorProfile = '/api/marketplace/me/mentor-profile';
const ownOffers = '/api/marketplace/me/offers';
const ownRequests = '/api/marketplace/me/requests';
const ownOrders = '/api/marketplace/me/orders';
const orders = '/api/marketplace/orders';
const timeZone = 'America/Sao_Paulo';
const services = {
  private_lesson: { title: 'Aula particular de apresentação', priceCents: 12000, included: 'Um encontro e resumo com próximos passos.' },
  human_review: { title: 'Avaliação humana de gravação', priceCents: 8500, included: 'Devolutiva humana com um ciclo de esclarecimento.' },
  development_mentoring: { title: 'Mentoria com plano de desenvolvimento', priceCents: 38000, included: 'Dois encontros, plano de desenvolvimento e check-ins.' },
} satisfies Record<OfferService, { title: string; priceCents: number; included: string }>;
const serviceTypes = Object.keys(services) as OfferService[];
type Actor = { userId: string; orgId: string; host: string };
type Scenario = { origin: MarketplaceExampleOrigin; service: OfferService; buyer: Actor; seller: Actor };
type Api = <T>(method: HTTPMethods, path: string, payload?: object | Buffer, contentType?: string) => Promise<T>;

class ExampleUnavailable extends Error {}
const id = (...parts: string[]) => seedId(`marketplace-examples-v1:${parts.join(':')}`);
const app = await createApp({ databaseUrl, storageRoot, evaluationProvider: 'mock', avulsoMetricOrigin: 'synthetic' });
const sessions = new Map<string, { headers: Record<string, string>; call: Api }>();

async function callAs(actor: Actor): Promise<Api> {
  const liveSession = sessions.get(actor.userId);
  if (liveSession) return liveSession.call;
  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  await app.db.transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))', [actor.orgId]);
    const active = await client.query(`SELECT 1 FROM users u JOIN orgs o ON o.id=u.org_id
      JOIN domains d ON d.org_id=o.id WHERE u.org_id=$1 AND u.id=$2 AND d.hostname=$3
        AND o.status='active' AND u.status='active' AND u.archived_at IS NULL
        AND o.privacy_erasure_started_at IS NULL AND u.privacy_erasure_started_at IS NULL
      FOR SHARE OF o FOR UPDATE OF u`, [actor.orgId, actor.userId, actor.host]);
    if (!active.rowCount) throw new ExampleUnavailable('Uma conta de demonstração está indisponível.');
    await client.query(`INSERT INTO sessions(org_id,user_id,hostname,token_hash,expires_at)
      VALUES($1,$2,$3,$4,clock_timestamp()+interval '15 minutes')`, [actor.orgId, actor.userId, actor.host, tokenHash]);
    await client.query(`INSERT INTO audit_events(org_id,actor_user_id,event_type,metadata) VALUES($1,$2,'session_started',$3)`,
      [actor.orgId, actor.userId, { hostname: actor.host, synthetic: true }]);
  });
  const headers = { host: actor.host, cookie: `matraca_session=${token}`, 'x-matraca-request': '1' };
  const call: Api = async (method, path, payload, contentType) => {
    const response = await app.inject({ method, url: path, payload, headers: {
      ...headers, ...(contentType ? { 'content-type': contentType } : {}),
    } });
    if (response.statusCode >= 300) {
      throw new Error(`${method} ${path} retornou ${response.statusCode}. ${response.json<{ error?: string }>().error ?? ''}`);
    }
    return response.json();
  };
  sessions.set(actor.userId, { headers, call });
  return call;
}

async function prepare(): Promise<MarketplaceExamples> {
  return app.db.transaction(async client => {
    const demo = await client.query("SELECT 1 FROM app_metadata WHERE key='demo' AND value->>'createdBy'='seed'");
    if (!demo.rowCount) throw new Error('Execute o seed local do sandbox antes dos exemplos do marketplace.');
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))', [orgId]);
    const direct = await client.query(`SELECT 1 FROM orgs o JOIN domains d ON d.org_id=o.id
      WHERE o.id=$1 AND o.kind='matraca' AND o.status='active' AND o.privacy_erasure_started_at IS NULL
        AND d.hostname=$2 FOR SHARE OF o`, [orgId, domain]);
    if (!direct.rowCount) throw new ExampleUnavailable('O portal direto sintético está indisponível.');
    const stored = (await client.query<{ value: MarketplaceExamples }>(
      'SELECT value FROM app_metadata WHERE key=$1 FOR UPDATE', [marketplaceExamplesKey],
    )).rows[0]?.value;
    for (const user of Object.values(people)) {
      if (!stored) {
        const inserted = await client.query(`INSERT INTO users(id,org_id,email,name,roles,status)
          VALUES($1,$2,$3,$4,$5,'active') ON CONFLICT DO NOTHING`,
        [user.userId, user.orgId, user.email, user.name, user.roles]);
        if (!inserted.rowCount) throw new ExampleUnavailable('Uma conta de demonstração não pode ser reservada.');
        if (user.roles.includes('mentor')) {
          await client.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [orgId, user.userId]);
        }
        if (user.roles.includes('student')) await grantInitialCreditInTransaction(client, user);
      }
      const active = await client.query(`SELECT 1 FROM users WHERE org_id=$1 AND id=$2 AND email=$3
        AND roles @> $4::text[] AND status='active' AND archived_at IS NULL AND privacy_erasure_started_at IS NULL
        FOR SHARE`, [user.orgId, user.userId, user.email, user.roles]);
      if (!active.rowCount) throw new ExampleUnavailable('Uma conta de demonstração está indisponível.');
    }
    if (stored) return stored;
    const empty: MarketplaceExamples = { marketplaceExamples: [] };
    await client.query('INSERT INTO app_metadata(key,value) VALUES($1,$2)', [marketplaceExamplesKey, empty]);
    return empty;
  });
}

function offerDraft(service: OfferService): OfferDraft {
  const setting = services[service];
  return {
    ...newOfferDraft(service), title: setting.title,
    description: 'Atendimento sintético para praticar a abertura de uma apresentação curta.',
    objectives: ['Apresentar a ideia principal com clareza.'], included: [setting.included],
    requiredInputs: ['Uma situação de comunicação para praticar.'], language: 'Português',
    priceCents: setting.priceCents, capacity: 8,
  };
}

async function approveMentor(actor: typeof people.mentor) {
  const mentor = await callAs(actor);
  let profile = await mentor<MentorProfileView>('GET', mentorProfile);
  if (profile.application.status === 'approved') return;
  if (profile.application.status === 'draft') {
    if (profile.profile.revision === 0) {
      profile = await mentor<MentorProfileView>('PUT', mentorProfile, {
        expectedRevision: 0, avatarAssetId: null, proofAssetIds: [],
        draft: {
          displayName: actor.name, bio: 'Ajudo a estruturar apresentações e a praticar uma comunicação clara.',
          specialties: ['Apresentações'], languages: ['Português'], formats: ['online'],
          declaredExperience: 'Perfil criado para a demonstração sintética do Matraca.', serviceCapabilities: serviceTypes,
        },
      });
    }
    profile = await mentor<MentorProfileView>('POST', `${mentorProfile}/submit`, {
      expectedRevision: profile.profile.revision, expectedApplicationRevision: profile.application.revision,
    });
  }
  if (profile.application.status !== 'pending') throw new ExampleUnavailable('A curadoria de um perfil de demonstração está indisponível.');
  const review = await callAs(operator);
  await review('POST', `/api/backoffice/marketplace/mentor-profiles/${actor.userId}/decisions`, {
    expectedRevision: profile.profile.revision, expectedApplicationRevision: profile.application.revision,
    action: 'approve', reason: 'Perfil sintético para a demonstração local.',
  });
}

async function ensureCalendar(mentor: Api) {
  const path = '/api/marketplace/me/calendar';
  const { revision } = await mentor<MarketplaceCalendarView>('GET', path);
  if (revision !== 0) return;
  await mentor('PUT', path, {
    expectedRevision: 0, timeZone, exceptions: [], minNoticeMinutes: 1440,
    bufferBeforeMinutes: 0, bufferAfterMinutes: 15,
    weekly: Array.from({ length: 5 }, (_, day) => ({ weekday: day + 1, startMinute: 540, endMinute: 1020 })),
  });
}

async function offerSource(mentor: Api, service: OfferService): Promise<CheckoutSource> {
  let { offer } = await mentor<{ offer: OwnOffer }>('POST', ownOffers, {
    clientKey: id('offer', service), draft: offerDraft(service),
  });
  if (offer.status === 'draft') {
    const route = `${ownOffers}/${offer.id}`;
    const preview = await mentor<OfferPreview>('GET', `${route}/preview`);
    ({ offer } = await mentor<{ offer: OwnOffer }>('POST', `${route}/publish`, {
      expectedRevision: offer.revision, policyVersion: preview.policyVersion,
    }));
  }
  if (offer.status !== 'published' || !offer.published) throw new ExampleUnavailable('Uma oferta de demonstração está indisponível.');
  return { kind: 'offer', offerId: offer.id, offerVersion: offer.published.version };
}

async function ensureRequest(buyer: Api, service: OfferService) {
  const availability = service === 'human_review' ? [] : [{ weekday: 1, period: 'morning' }];
  const response = await buyer<OwnRequest>('POST', ownRequests, {
    clientKey: id('request', service), draft: {
      ...newRequestDraft(service), title: `Procuro ajuda · ${services[service].title}`,
      objective: 'Quero preparar uma abertura clara para uma apresentação curta.',
      desiredOutcome: 'Começar com uma frase clara e uma pausa.', language: 'Português', timezone: timeZone,
      availability, publicationDays: 30,
    },
  });
  if (response.effectiveStatus === 'draft' || response.effectiveStatus === 'expired') {
    return buyer<OwnRequest>('POST', `${ownRequests}/${response.id}/publish`, {
      expectedRevision: response.revision, previewConfirmed: true,
    });
  }
  if (response.effectiveStatus !== 'open' && response.effectiveStatus !== 'selection_reserved') {
    throw new ExampleUnavailable('Uma demanda de demonstração está indisponível.');
  }
  return response;
}

async function ensureProposal(mentor: Api, request: OwnRequest, scenario: Scenario) {
  const clientKey = id('proposal', scenario.service);
  const existing = (await app.db.query<{ id: string }>(`SELECT id FROM marketplace_proposals
    WHERE org_id=$1 AND mentor_id=$2 AND request_id=$3 AND client_key=$4`,
  [orgId, scenario.seller.userId, request.id, clientKey])).rows[0];
  const route = `/api/marketplace/requests/${request.id}/proposals`;
  const terms = { expectedRequestVersion: request.published!.version, draft: offerDraft(scenario.service), validForHours: 48 };
  if (!existing) {
    const preview = await mentor<ProposalPreview>('POST', `${route}/preview`, terms);
    return (await mentor<{ proposal: MarketplaceProposal }>('POST', route, {
      ...terms, policyVersion: preview.policyVersion, clientKey,
    })).proposal;
  }
  const own = `/api/marketplace/proposals/${existing.id}`;
  const { proposal } = await mentor<{ proposal: MarketplaceProposal }>('GET', own);
  if (proposal.status !== 'expired' && proposal.status !== 'outdated') return proposal;
  if (!proposal.canRevise) throw new ExampleUnavailable('Uma proposta de demonstração está indisponível.');
  const preview = await mentor<ProposalPreview>('POST', `${route}/preview`, terms);
  return (await mentor<{ proposal: MarketplaceProposal }>('PUT', own, {
    ...terms, policyVersion: preview.policyVersion, expectedRevision: proposal.revision,
  })).proposal;
}

function selectedSource(requestId: string, selection: MarketplaceSelection, requestRevision: number): CheckoutSource {
  return { kind: 'selection', requestId, selectionId: selection.id, proposalId: selection.proposalId,
    proposalVersion: selection.proposalVersion, requestRevision };
}

async function proposalSource(buyer: Api, mentor: Api, scenario: Scenario, attempt: string): Promise<CheckoutSource> {
  const request = await ensureRequest(buyer, scenario.service);
  const proposal = await ensureProposal(mentor, request, scenario);
  let clientKey = id('selection', attempt);
  while (true) {
    const previous = (await app.db.query<{ id: string }>(`SELECT id FROM marketplace_selections
      WHERE org_id=$1 AND request_id=$2 AND client_key=$3`, [orgId, request.id, clientKey])).rows[0];
    if (!previous) break;
    if (request.selection?.status === 'reserved' && request.selection.id === previous.id) {
      return selectedSource(request.id, request.selection, request.revision);
    }
    clientKey = id('selection-retry', previous.id);
  }
  if (request.selection?.status === 'reserved' || proposal.status !== 'submitted') {
    throw new ExampleUnavailable('Uma seleção de demonstração está indisponível.');
  }
  const { selection, requestRevision } = await buyer<{ selection: MarketplaceSelection; requestRevision: number }>(
    'POST', `${ownRequests}/${request.id}/select`, {
      clientKey, expectedRequestRevision: request.revision, proposalId: proposal.id,
      expectedProposalRevision: proposal.revision, proposalVersion: proposal.version,
    },
  );
  return selectedSource(request.id, selection, requestRevision);
}

function syntheticWav() {
  const rate = 16_000;
  const dataBytes = rate * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);
  // A generated tone gives the sandbox a playable file without using a person's voice.
  for (let sample = 0; sample < rate; sample++) {
    wav.writeInt16LE(Math.round(4000 * Math.sin(2 * Math.PI * 440 * sample / rate)), 44 + 2 * sample);
  }
  return wav;
}

async function ensureRecording(actor: Actor, buyer: Api) {
  const objective = 'Exemplo local AV17 · praticar uma abertura de apresentação';
  const key = `${marketplaceExamplesKey}:recording:${actor.userId}`;
  const known = (await app.db.query<{ id: string }>(`SELECT value->>'recordingId' AS id FROM app_metadata WHERE key=$1`, [key])).rows[0];
  const recording = (await app.db.query<{ id: string; available: boolean }>(`SELECT id,
    media_retired_at IS NULL AND media_removed_at IS NULL AND created_at>clock_timestamp()-interval '30 days' AS available
    FROM recordings WHERE org_id=$1 AND student_id=$2 AND purpose='free'
      AND CASE WHEN $3::uuid IS NULL THEN objective=$4 ELSE id=$3 END ORDER BY created_at LIMIT 1`,
  [orgId, actor.userId, known?.id ?? null, objective])).rows[0];
  if ((known || recording) && !recording?.available) throw new ExampleUnavailable('Uma gravação sintética está indisponível.');
  if (known) return;

  let recordingId = recording?.id;
  if (!recordingId) {
    const form = new FormData();
    form.append('metadata', JSON.stringify({ purpose: 'free', source: 'upload', objective }));
    form.append('file', new Blob([new Uint8Array(syntheticWav())], { type: 'audio/wav' }), 'apresentacao-sintetica-av17.wav');
    const upload = new Response(form);
    const created = await buyer<{ recording: { id: string } }>('POST', '/api/recordings',
      Buffer.from(await upload.arrayBuffer()), upload.headers.get('content-type') ?? undefined);
    recordingId = created.recording.id;
  }
  await app.db.query('INSERT INTO app_metadata(key,value) VALUES($1,$2) ON CONFLICT DO NOTHING', [key, { recordingId }]);
}

async function createOrder(scenario: Scenario, buyer: Api, clientKey: string) {
  const seller = await callAs(scenario.seller);
  if (scenario.service !== 'human_review') await ensureCalendar(seller);
  const source = scenario.origin === 'offer'
    ? await offerSource(seller, scenario.service)
    : await proposalSource(buyer, seller, scenario, clientKey);
  let startsAt: string | undefined;
  if (scenario.service !== 'human_review') {
    const slots = await buyer<MarketplaceSlotsView>('POST', `${ownOrders}/slots`, { source, days: 14 });
    startsAt = slots.slots.find(slot => Date.parse(slot.startsAt) >= Date.parse(slots.serverNow) + 48 * 3_600_000)?.startsAt;
    if (!startsAt) throw new ExampleUnavailable('Nenhum horário futuro está disponível na agenda de demonstração.');
  }
  const preview = await buyer<CheckoutPreview>('POST', `${ownOrders}/preview`, { source, startsAt });
  return (await buyer<{ order: MarketplaceOrder }>('POST', ownOrders, {
    source, startsAt, previewFingerprint: preview.previewFingerprint, clientKey, termsConfirmed: true,
  })).order;
}

async function purchase(scenario: Scenario) {
  let clientKey = id('order', scenario.origin, scenario.service);
  while (true) {
    const previous = (await app.db.query<{ id: string; activated: boolean; cancelled_by_seed: boolean }>(`SELECT o.id,
      EXISTS(SELECT 1 FROM marketplace_order_events e WHERE (e.org_id,e.order_id)=(o.org_id,o.id) AND e.kind='activated') AS activated,
      EXISTS(SELECT 1 FROM marketplace_order_events e WHERE (e.org_id,e.order_id)=(o.org_id,o.id)
        AND e.client_key=$4 AND e.kind='cancelled') AS cancelled_by_seed
      FROM marketplace_orders o WHERE o.org_id=$1 AND o.client_id=$2 AND o.client_key=$3`,
    [orgId, scenario.buyer.userId, clientKey, id('void', clientKey)])).rows[0];
    if (previous?.activated) return previous.id;

    const buyer = await callAs(scenario.buyer);
    if (scenario.service === 'human_review') await ensureRecording(scenario.buyer, buyer);
    const order = previous
      ? (await buyer<{ order: MarketplaceOrder }>('GET', `${orders}/${previous.id}`)).order
      : await createOrder(scenario, buyer, clientKey);
    const path = `${orders}/${order.id}`;
    if (order.canSimulate) {
      const paid = await buyer<{ order: MarketplaceOrder; simulated: boolean }>('POST', `${path}/simulate-payment`, { eventId: id('pay', clientKey) });
      if (paid.simulated && paid.order.status === 'awaiting_inputs' && paid.order.paymentStatus === 'approved') return paid.order.id;
      if (paid.order.cancellationReason !== 'checkout_expired' && paid.order.cancellationReason !== 'selection_unavailable') {
        throw new Error('O pagamento simulado do exemplo não foi confirmado.');
      }
    } else if (order.status === 'awaiting_payment' && order.cancellationMode === 'void'
      && Date.parse(order.checkoutExpiresAt) <= Date.parse(order.serverNow)) {
      // An interrupted checkout owns a finite hold. Void it through the same API before claiming another.
      await buyer('POST', `${path}/cancel`, { clientKey: id('void', clientKey), expectedRevision: order.revision,
        expectedBookingId: order.booking?.id, expectedCancellationMode: 'void' });
    } else if (!previous?.cancelled_by_seed && order.cancellationReason !== 'checkout_expired'
      && order.cancellationReason !== 'selection_unavailable') {
      throw new ExampleUnavailable('Uma contratação de demonstração está indisponível.');
    }
    clientKey = id('order-retry', order.id);
  }
}

async function seed() {
  const progress = await prepare();
  const pending = serviceTypes.flatMap(service => [
    { service, origin: 'offer', buyer: people.dual, seller: people.mentor },
    { service, origin: 'selection', buyer: people.client, seller: people.dual },
  ] as const).filter(scenario => !progress.marketplaceExamples.some(receipt =>
    receipt.origin === scenario.origin && receipt.service === scenario.service));
  if (!pending.length) return progress;
  await approveMentor(people.mentor);
  await approveMentor(people.dual);
  for (const scenario of pending) {
    const orderId = await purchase(scenario);
    progress.marketplaceExamples.push({ service: scenario.service, origin: scenario.origin, orderId });
    await app.db.query('UPDATE app_metadata SET value=$2,updated_at=clock_timestamp() WHERE key=$1', [marketplaceExamplesKey, progress]);
  }
  return progress;
}

const guard = await app.db.pool.connect();
try {
  await requireRuntimeDatabase(app.db, databaseUrl);
  if (!await scopeGuard(guard)) throw new Error('Os exemplos do marketplace exigem um sandbox local isolado.');
  await guard.query('SELECT pg_advisory_lock(hashtextextended($1,14))', [marketplaceExamplesKey]);
  const progress = await seed();
  process.stdout.write(JSON.stringify(progress) + '\n');
} catch (error) {
  if (!(error instanceof ExampleUnavailable)) throw error;
  process.stdout.write(JSON.stringify({ marketplaceExamples: [], unavailable: true } satisfies MarketplaceExamples) + '\n');
  process.stdout.write(`Exemplos do marketplace preservados. ${error.message}\n`);
} finally {
  try {
    for (const { headers } of sessions.values()) await app.inject({ method: 'POST', url: '/api/auth/logout', headers });
  } finally {
    guard.release(true);
    await app.close();
  }
}
