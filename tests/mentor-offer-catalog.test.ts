import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OfferCatalogPage, PublicOffer } from '../server/mentor-offer-catalog.js';
import { newOfferDraft, type OfferDraft, type OfferService } from '../server/mentor-offer-schema.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { createMentorProfileFixture, professional } from './mentor-profile-fixture.js';

const own = '/api/marketplace/me/offers';
const catalog = '/api/marketplace/offers';
const services = ['private_lesson', 'human_review', 'development_mentoring'] as const;
type OfferHead = { id: string; revision: number; status: string; published?: { version: number; document: { policyVersion: string } } };
const announced = {
  ...professional, serviceCapabilities: [...services], languages: ['Português', 'Inglês'], formats: ['online', 'in_person'],
} satisfies Parameters<Awaited<ReturnType<typeof createMentorProfileFixture>>['save']>[2];

function complete(service: OfferService, title: string, cents: number, overrides: Partial<OfferDraft> = {}) {
  return {
    ...newOfferDraft(service),
    title, description: 'Atendimento profissional para preparar uma apresentação.',
    objectives: ['Preparar uma conversa importante'], included: ['Orientação específica e próximos passos'],
    requiredInputs: ['Descreva seu objetivo de comunicação'], excluded: [],
    language: 'Português', format: 'online', priceCents: cents, capacity: 2, availableFrom: '2099-01-10',
    ...overrides,
  };
}

describe('AV07: catálogo, filtros e fronteiras do marketplace', () => {
  let f: Awaited<ReturnType<typeof createMentorProfileFixture>>;
  beforeAll(async () => { f = await createMentorProfileFixture(); });
  afterAll(async () => { await f?.close(); });

  async function approvedMentor(profile = announced) {
    const mentor = await f.mentor(), operator = await f.actor('backoffice', ['operator']);
    expect((await f.save(mentor, 0, profile)).statusCode).toBe(200);
    expect((await f.submit(mentor)).statusCode).toBe(200);
    expect((await f.decide(operator, mentor, 'approve')).statusCode).toBe(200);
    return { mentor, operator };
  }

  function anonymous(viewer: JourneyActor, path: string) {
    return f.app.inject({ method: 'GET', url: path, headers: { host: viewer.host } });
  }

  async function list(viewer: JourneyActor, query = '') {
    const response = await anonymous(viewer, `${catalog}${query ? `?${query}` : ''}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<OfferCatalogPage>();
  }

  async function create(mentor: JourneyActor, draft: object) {
    const response = await f.call(mentor, own, 'POST', { clientKey: randomUUID(), draft });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ offer: OfferHead }>().offer;
  }

  async function publish(mentor: JourneyActor, ready: OfferHead) {
    const previewResponse = await f.call(mentor, `${own}/${ready.id}/preview`);
    expect(previewResponse.statusCode, previewResponse.body).toBe(200);
    const preview = previewResponse.json<{ policyVersion: string; publishable: boolean }>();
    expect(preview.publishable, previewResponse.body).toBe(true);
    const response = await f.call(mentor, `${own}/${ready.id}/publish`, 'POST', {
      expectedRevision: ready.revision, policyVersion: preview.policyVersion,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ offer: OfferHead }>().offer;
  }

  it('apresenta versões publicadas em BRL e habilita avaliação humana e aula particular', async () => {
    const { mentor } = await approvedMentor();
    const lessons = await publish(mentor, await create(mentor, complete('private_lesson', 'Treino de conversa', 18000)));
    const review = await publish(mentor, await create(mentor, complete('human_review', 'Análise humana', 9500)));
    const program = await publish(mentor, await create(mentor, complete('development_mentoring', 'Mentoria prática', 32000)));
    const hidden = await create(mentor, complete('private_lesson', 'PRIVATE_DRAFT_SENTINEL', 1200));
    const page = await list(mentor, 'sort=price_asc');
    expect(page).toMatchObject({ page: 1, pageSize: 20, hasMore: false });
    expect(page.offers.map(offer => offer.id)).toEqual([review.id, lessons.id, program.id]);
    for (const offer of page.offers) {
      expect(offer.canContract).toBe(offer.document.serviceType !== 'development_mentoring');
      expect(offer.document.currency).toBe('BRL');
      expect(offer.version).toBe(1);
      expect(offer.mentor).toEqual({ mentorId: mentor.userId, displayName: professional.displayName, avatarUrl: null });
      const detail = await anonymous(mentor, `${catalog}/${offer.id}`);
      expect(detail.json()).toEqual({ offer });
      expect(detail.headers['cache-control']).toBe('no-store');
      expect(detail.body).not.toMatch(/PRIVATE_DRAFT_SENTINEL|clientKey|fingerprint|sourceDraftRevision|proofAsset|email/u);
    }
    expect((await anonymous(mentor, `${catalog}/${hidden.id}`)).statusCode).toBe(404);
    const capability = (await f.call(mentor, '/api/marketplace/capabilities')).json();
    expect(capability.capabilities).toMatchObject({
      mentor: true, mentorApproved: true, publishOffers: true, submitProposals: true,
      contractServices: false, accessClientMaterials: false,
    });
    expect(capability.services).toEqual({ private_lesson: true, human_review: true, development_mentoring: false });
    expect((await f.db.query('SELECT 1 FROM wallets WHERE user_id=$1', [mentor.userId])).rowCount).toBe(0);
  });

  it('combina filtros, normaliza nomes e especialidades e pagina valores iguais com ordem estável', async () => {
    const { mentor } = await approvedMentor({
      ...announced, displayName: 'Zéfiro Sintético'.normalize('NFD'), specialties: ['Apresentações'.normalize('NFD')],
    });
    const review = await publish(mentor, await create(mentor, complete('human_review', 'Retorno 100% prático', 9500, { language: 'português' })));
    const same = await publish(mentor, await create(mentor, complete('human_review', 'Devolutiva técnica', 9500)));
    await publish(mentor, await create(mentor, complete('private_lesson', 'Aula em outro formato', 12000, {
      language: 'Inglês', format: 'in_person', availableFrom: null,
    })));
    const params = new URLSearchParams({
      service: 'human_review', specialty: 'apresentações', language: 'português', format: 'online',
      mentorId: mentor.userId, minPriceCents: '9500', maxPriceCents: '9500', availableBy: '2099-01-10', maxDeliveryHours: '72',
    });
    expect((await list(mentor, params.toString())).offers.map(offer => offer.id)).toEqual([same.id, review.id]);
    params.set('q', 'Zéfiro');
    expect((await list(mentor, params.toString())).offers.map(offer => offer.id)).toEqual([same.id, review.id]);
    params.set('q', 'Apresentações');
    expect((await list(mentor, params.toString())).offers.map(offer => offer.id)).toEqual([same.id, review.id]);
    params.set('q', '100%');
    expect((await list(mentor, params.toString())).offers.map(offer => offer.id)).toEqual([review.id]);
    expect((await list(mentor, 'q=%25')).offers.map(offer => offer.id)).toEqual([review.id]);
    expect((await list(mentor, 'availableBy=2099-01-09')).offers).toEqual([]);
    expect((await list(mentor, 'maxDeliveryHours=71')).offers).toEqual([]);
    const first = await list(mentor, 'sort=price_asc&pageSize=1');
    const next = await list(mentor, 'sort=price_asc&pageSize=1&page=2');
    expect(first.offers.map(offer => offer.id)).toEqual([same.id]);
    expect(next.offers.map(offer => offer.id)).toEqual([review.id]);
    expect(first.hasMore && next.hasMore).toBe(true);
    expect((await list(mentor, 'sort=price_asc&pageSize=1&page=3')).hasMore).toBe(false);
    for (const invalid of ['pageSize=51', 'q=%00', 'minPriceCents=1.5', 'minPriceCents=2&maxPriceCents=1',
      'availableBy=2099-02-30', 'service=private_lesson&maxDeliveryHours=12', 'sort=raw']) {
      expect((await anonymous(mentor, `${catalog}?${invalid}`)).statusCode).toBe(400);
    }
  });

  it('usa a publicação atual do perfil e da oferta, mesmo enquanto ambos têm rascunhos', async () => {
    const { mentor, operator } = await approvedMentor();
    const draft = complete('human_review', 'Avaliação original', 9500);
    const published = await publish(mentor, await create(mentor, draft));
    expect((await f.call(mentor, `${own}/${published.id}`, 'PUT', {
      expectedRevision: published.revision, draft: { ...draft, title: 'TEXTO_RESERVADO', priceCents: 15500 },
    })).statusCode).toBe(200);
    const newProfile = { ...announced, displayName: 'NOME_NAO_PUBLICADO', languages: ['Inglês'] };
    expect((await f.save(mentor, 1, newProfile)).statusCode).toBe(200);
    expect((await f.submit(mentor)).statusCode).toBe(200);
    const detail = (await anonymous(mentor, `${catalog}/${published.id}`)).json<{ offer: PublicOffer }>().offer;
    expect(detail.mentor.displayName).toBe(professional.displayName);
    expect(detail.document).toMatchObject({ title: 'Avaliação original', priceCents: 9500 });
    expect((await list(mentor, 'q=TEXTO_RESERVADO')).offers).toEqual([]);
    expect((await f.decide(operator, mentor, 'approve')).statusCode).toBe(200);
    expect((await list(mentor)).offers).toEqual([]);
    expect((await anonymous(mentor, `${catalog}/${published.id}`)).statusCode).toBe(404);
    const owner = (await f.call(mentor, `${own}/${published.id}`)).json().offer;
    expect(owner).toMatchObject({ status: 'published', publicVisible: false, pendingChanges: true });
  });

  it('suspende publicações na mesma transação e exige retomada após nova aprovação', async () => {
    const { mentor, operator } = await approvedMentor();
    const first = await publish(mentor, await create(mentor, complete('human_review', 'Primeira avaliação', 9100)));
    const second = await publish(mentor, await create(mentor, complete('private_lesson', 'Aula de ensaio', 12000)));
    expect((await f.decide(operator, mentor, 'suspend')).statusCode).toBe(200);
    const paused = await f.db.query('SELECT id,revision,status,published_version FROM mentor_offers WHERE mentor_id=$1',
      [mentor.userId]);
    expect(paused.rows).toEqual(expect.arrayContaining([first, second].map(offer => ({
      id: offer.id, revision: offer.revision + 1, status: 'paused', published_version: 1,
    }))));
    expect((await list(mentor)).offers).toEqual([]);
    expect((await f.decide(operator, mentor, 'reopen')).statusCode).toBe(200);
    expect((await f.submit(mentor)).statusCode).toBe(200);
    expect((await f.decide(operator, mentor, 'approve')).statusCode).toBe(200);
    expect((await list(mentor)).offers).toEqual([]);
    const resumed = await f.call(mentor, `${own}/${first.id}/resume`, 'POST', {
      expectedRevision: first.revision + 1, policyVersion: first.published?.document.policyVersion,
    });
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect((await list(mentor)).offers.map(offer => offer.id)).toEqual([first.id]);
  });

  it('isola outros hosts Matraca, parceiro e backoffice e esconde oferta sem o papel atual', async () => {
    const { mentor, operator } = await approvedMentor();
    const offer = await publish(mentor, await create(mentor, complete('private_lesson', 'Aula local', 15000)));
    const other = await f.actor(), partner = await f.actor('partner');
    expect((await list(other)).offers).toEqual([]);
    expect((await anonymous(other, `${catalog}/${offer.id}`)).statusCode).toBe(404);
    for (const actor of [partner, operator]) {
      expect((await anonymous(actor, catalog)).statusCode).toBe(404);
      expect((await anonymous(actor, `${catalog}/${offer.id}`)).statusCode).toBe(404);
    }
    await f.db.query("UPDATE users SET roles=ARRAY['student'] WHERE id=$1", [mentor.userId]);
    expect((await list(mentor)).offers).toEqual([]);
    expect((await anonymous(mentor, `${catalog}/${offer.id}`)).statusCode).toBe(404);
  });

  it('expurga rascunho e versões publicadas do mentor sem copiar conteúdo do perfil', async () => {
    const { mentor } = await approvedMentor();
    const draft = complete('human_review', 'Avaliação histórica', 18000);
    const original = await publish(mentor, await create(mentor, draft));
    const change = await f.call(mentor, `${own}/${original.id}`, 'PUT', {
      expectedRevision: original.revision, draft: { ...draft, title: 'Avaliação revista', priceCents: 21000 },
    });
    expect(change.statusCode, change.body).toBe(200);
    const revised = await publish(mentor, change.json<{offer: OfferHead}>().offer);
    expect(revised.published?.version).toBe(2);
    const versions = await f.db.query<{ data: unknown }>('SELECT data FROM mentor_offer_versions WHERE offer_id=$1', [original.id]);
    expect(versions.rows).toHaveLength(2);
    expect(JSON.stringify(versions.rows)).not.toContain(professional.bio);
    const scope = { orgId: mentor.orgId, userId: mentor.userId };
    const preview = await privacyPlan(f.db, f.storage, scope);
    expect(preview).toMatchObject({ mentorOffers: 1, mentorOfferVersions: 2 });
    await applyPrivacy(f.db, f.storage, scope, preview.fingerprint);
    expect((await anonymous(mentor, `${catalog}/${original.id}`)).statusCode).toBe(404);
    expect((await f.db.query('SELECT 1 FROM mentor_offers WHERE id=$1', [original.id])).rowCount).toBe(0);
    expect((await f.db.query('SELECT 1 FROM mentor_offer_versions WHERE offer_id=$1', [original.id])).rowCount).toBe(0);
    expect(await privacyPlan(f.db, f.storage, scope)).toMatchObject({ mentorOffers: 0, mentorOfferVersions: 0 });
  });
});
