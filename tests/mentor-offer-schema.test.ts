import { describe, expect, it } from 'vitest';
import { buildPublishedOfferDocument, getOfferPolicy, OFFER_POLICY_VERSION } from '../server/mentor-offer-policy.js';
import { newOfferDraft, normalizeOfferDraft, offerDateSchema, offerDraftSchema, offerProfileCompatibilityIssues,
  offerPublicationIssues, offerVersionContent, publishableOfferSchema, readPublishedOfferDocument,
  type OfferDraft, type OfferService, type OfferVersionContentRow } from '../server/mentor-offer-schema.js';

const services: OfferService[] = ['private_lesson', 'human_review', 'development_mentoring'];
function complete(serviceType: OfferService = 'human_review'): OfferDraft {
  return { ...newOfferDraft(serviceType), title: 'Pratique uma apresentação',
    description: 'Prepare uma apresentação com estrutura e uma mensagem central clara.',
    language: 'Português', priceCents: 12_345, capacity: 2, availableFrom: '2026-12-15',
    objectives: ['Apresentar uma ideia'], included: ['Orientação sobre a estrutura'], requiredInputs: ['Objetivo da apresentação'] };
}
const publish = (service: OfferService = 'human_review') => buildPublishedOfferDocument(complete(service), OFFER_POLICY_VERSION);
const row = (service: OfferService = 'human_review'): OfferVersionContentRow => ({ service_type: service, ...offerVersionContent(publish(service)) });

describe('AV07 contrato público e privado de ofertas', () => {
  it.each(services)('rascunho %s sugere condições sem inventar preço ou tornar a oferta publicável', service => {
    const draft = newOfferDraft(service);
    expect(offerDraftSchema.safeParse(draft).success).toBe(true);
    expect(draft).toMatchObject({ serviceType: service, priceCents: null, language: '', availableFrom: null });
    expect(publishableOfferSchema.safeParse(draft).success).toBe(false);
    expect(offerPublicationIssues(draft).map(issue => issue.path)).toEqual(expect.arrayContaining(['priceCents', 'language', 'included', 'requiredInputs']));
    expect(() => buildPublishedOfferDocument(draft, OFFER_POLICY_VERSION)).toThrow(expect.objectContaining({ statusCode: 400 }));
    draft.included.push('Somente esta instância');
    expect(newOfferDraft(service).included).toEqual([]);
  });

  it('defaults respeitam os três limites operacionais aprovados sem preço padrão', () => {
    expect(newOfferDraft('private_lesson').details).toEqual({ sessionCount: 1, durationMinutes: 50, recordingIncluded: false });
    expect(newOfferDraft('human_review').details).toEqual({ fileCount: 1, maxRecordingSeconds: 300,
      supportedMedia: ['audio', 'video'], deliveryHours: 72, clarificationRounds: 1, clarificationRequestHours: 48, clarificationResponseHours: 48 });
    expect(newOfferDraft('development_mentoring').details).toEqual({ durationWeeks: 4, meetingCount: 2,
      meetingMinutes: 50, checkInsPerWeek: 1, responseBusinessDays: 2 });
  });

  it.each(services)('publicação %s tem preço inteiro, política de demonstração e projeção reversível', service => {
    const document = publish(service), stored = offerVersionContent(document);
    expect(document).toMatchObject({ currency: 'BRL', policyVersion: 'marketplace-demo-v1', priceCents: 12_345, serviceType: service });
    expect(readPublishedOfferDocument({ service_type: service, ...stored })).toEqual(document);
    expect(Object.keys(stored).sort()).toEqual(['available_from', 'capacity', 'currency', 'data', 'description', 'format', 'language', 'price_cents', 'title']);
    expect(Object.keys(stored.data as object).sort()).toEqual(['details', 'excluded', 'included', 'objectives', 'policyVersion', 'requiredInputs', 'terms']);
    expect(document).not.toHaveProperty('clientKey'); expect(document).not.toHaveProperty('canContract');
    expect(document).not.toHaveProperty('mentorId'); expect(document).not.toHaveProperty('status');
  });

  it('normalização é determinística, não muta o input e preserva ordem e preço explícitos', () => {
    const draft = { ...complete(), title: '  Apresentac\u0327a\u0303o  ', language: '  Português  ', included: ['  Segunda parte ', ' Primeira parte '] };
    const normalized = normalizeOfferDraft(draft);
    expect(normalized.title).toBe('Apresentação'); expect(normalized.language).toBe('Português');
    expect(normalized.included).toEqual(['Segunda parte', 'Primeira parte']); expect(normalized.priceCents).toBe(12_345);
    expect(draft.included[0]).toBe('  Segunda parte ');
    const reordered = Object.fromEntries(Object.entries(draft).reverse());
    expect(JSON.stringify(normalizeOfferDraft(reordered))).toBe(JSON.stringify(normalized));
    expect(() => normalizeOfferDraft({ ...draft, included: [' Café ', 'Cafe\u0301'] })).toThrow(expect.objectContaining({ statusCode: 400 }));
  });

  it.each(['title', 'description', 'language', 'objectives', 'included', 'requiredInputs', 'excluded'] as const)(
    'recusa NUL em %s com400 antes de persistir texto ou JSONB', field => {
      const draft = complete();
      const value = Array.isArray(draft[field]) ? ['Conteúdo\u0000não persistível'] : 'Conteúdo\u0000não persistível';
      const invalid = { ...draft, [field]: value };
      expect(offerDraftSchema.safeParse(invalid).success).toBe(false);
      expect(() => normalizeOfferDraft(invalid)).toThrow(expect.objectContaining({ statusCode: 400 }));
      expect(() => buildPublishedOfferDocument(invalid, OFFER_POLICY_VERSION)).toThrow(expect.objectContaining({ statusCode: 400 }));
    });

  it('preserva texto multilinha e tabulações internas permitidos pelo PostgreSQL', () => {
    const description = 'Primeira linha da apresentação.\nSegunda linha\tcom detalhe.\r\nÚltima orientação.';
    const draft = { ...complete(), description, included: ['Orientação inicial\nPróximo passo'] };
    expect(normalizeOfferDraft(draft).description).toBe(description);
    const document = buildPublishedOfferDocument(draft, OFFER_POLICY_VERSION);
    expect(document.description).toBe(description);
    expect(document.included).toEqual(draft.included);
    expect(readPublishedOfferDocument({ service_type: document.serviceType, ...offerVersionContent(document) })).toEqual(document);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER, Infinity, NaN, '10000', true])('recusa preço inválido %s sem coerção', value => {
    expect(offerDraftSchema.safeParse({ ...complete(), priceCents: value }).success).toBe(false);
    expect(publishableOfferSchema.safeParse({ ...complete(), priceCents: value }).success).toBe(false);
  });

  it('centavos no limite são válidos; rascunho null não é zero nem valor comercial presumido', () => {
    expect(publishableOfferSchema.safeParse({ ...complete(), priceCents: 1 }).success).toBe(true);
    expect(publishableOfferSchema.safeParse({ ...complete(), priceCents: 100_000_000 }).success).toBe(true);
    expect(publishableOfferSchema.safeParse({ ...complete(), priceCents: 100_000_001 }).success).toBe(false);
    expect(normalizeOfferDraft({ ...complete(), priceCents: null }).priceCents).toBeNull();
  });

  it.each([{ roles: ['operator'] }, { currency: 'USD' }, { terms: ['Condição enviada pelo mentor'] },
    { policyVersion: 'marketplace-demo-v1' }, { approved: true }, { liveEligible: true }, { price: 1 }, { mentorId: 'outro' }])(
    'campos de autoridade e política não entram no rascunho: %j', extra => {
      expect(() => normalizeOfferDraft({ ...complete(), ...extra })).toThrow(expect.objectContaining({ statusCode: 400 }));
    });

  it('recusa campos cruzados, condições fixas alteradas e modalidade presencial na avaliação assíncrona', () => {
    const review = complete();
    for (const details of [{ ...review.details, durationMinutes: 50 }, { ...review.details, fileCount: 2 },
      { ...review.details, clarificationResponseHours: 72 }, { ...review.details, supportedMedia: ['video', 'video'] }]) {
      expect(offerDraftSchema.safeParse({ ...review, details }).success).toBe(false);
    }
    expect(offerDraftSchema.safeParse({ ...review, format: 'in_person' }).success).toBe(false);
    expect(offerDraftSchema.safeParse({ ...review, serviceType: 'private_lesson' }).success).toBe(false);
    expect(offerDraftSchema.safeParse({ ...complete('private_lesson'), details: { sessionCount: 1, durationMinutes: 50, recordingIncluded: true } }).success).toBe(false);
  });

  it('prazo de avaliação e duração da mídia não ultrapassam o insumo e a retenção do piloto', () => {
    const review = complete();
    for (const [maxRecordingSeconds, deliveryHours] of [[30, 1], [300, 168]]) {
      expect(publishableOfferSchema.safeParse({ ...review, details: { ...review.details, maxRecordingSeconds, deliveryHours } }).success).toBe(true);
    }
    for (const details of [{ ...review.details, maxRecordingSeconds: 301 }, { ...review.details, maxRecordingSeconds: 29 },
      { ...review.details, deliveryHours: 169 }, { ...review.details, deliveryHours: 0 }, { ...review.details, deliveryHours: 1.5 }]) {
      expect(offerDraftSchema.safeParse({ ...review, details }).success).toBe(false);
    }
    expect(168 + 48 + 48).toBeLessThan(30 * 24);
    expect(offerPublicationIssues({ ...review, details: { ...review.details, deliveryHours: null } }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ path: 'details.deliveryHours' })]));
  });

  it('programa e aula não aceitam duração/quantidades ilimitadas', () => {
    const program = complete('development_mentoring');
    for (const change of [{ durationWeeks: 27 }, { meetingCount: 0 }, { meetingMinutes: 181 }, { checkInsPerWeek: 8 }, { responseBusinessDays: 11 }]) {
      expect(offerDraftSchema.safeParse({ ...program, details: { ...program.details, ...change } }).success).toBe(false);
    }
    const lesson = complete('private_lesson');
    for (const durationMinutes of [0, 14, 181]) expect(offerDraftSchema.safeParse({ ...lesson, details: { ...lesson.details, durationMinutes } }).success).toBe(false);
    expect(publishableOfferSchema.safeParse({ ...lesson, capacity: 0 }).success).toBe(false);
    expect(publishableOfferSchema.safeParse({ ...lesson, capacity: 101 }).success).toBe(false);
  });

  it('valida data de calendário sem fuso, rollover ou ano zero', () => {
    for (const value of ['2024-02-29', '2000-02-29', '2026-12-31']) expect(offerDateSchema.safeParse(value).success).toBe(true);
    for (const value of ['2026-02-29', '1900-02-29', '2026-04-31', '2026-13-01', '0000-01-01',
      '2026-1-01', '2026-12-15T00:00:00Z', ' 2026-12-15 ']) expect(offerDateSchema.safeParse(value).success).toBe(false);
  });

  it('compatibilidade usa somente os serviços, formato e idioma do perfil fornecido', () => {
    const offer = complete(), profile = { serviceCapabilities: ['human_review'] as const, formats: ['online'] as const, languages: ['PORTUGUE\u0302S'] };
    expect(offerProfileCompatibilityIssues(offer, profile)).toEqual([]);
    expect(offerProfileCompatibilityIssues(offer, { serviceCapabilities: [], formats: ['in_person'], languages: ['English'] })
      .map(issue => issue.code)).toEqual(['service_not_approved', 'format_not_approved', 'language_not_approved']);
  });

  it('política exige confirmação da versão corrente e não permite mutação de termos pelo chamador', () => {
    expect(() => buildPublishedOfferDocument(complete(), 'marketplace-demo-v0')).toThrow(expect.objectContaining({ statusCode: 409 }));
    const policy = getOfferPolicy('human_review');
    expect(() => (policy.terms as string[]).push('Troca indevida')).toThrow();
    expect(getOfferPolicy('human_review').terms).not.toContain('Troca indevida');
    expect(publish().terms.join(' ')).toContain('48 horas corridas');
    expect(publish().terms.join(' ')).toContain('não prorroga sua retenção');
    expect(publish('private_lesson').terms.join(' ')).toContain('mesmo que a aula ainda não tenha começado');
    expect(publish('development_mentoring').terms.join(' ')).toContain('primeiro encontro também estiver a pelo menos 24 horas');
  });

  it('leitura histórica conserva seus termos sem reconstruir a política atual', () => {
    const stored = row(), originalTerms = ['Condição histórica preservada na versão.'];
    stored.data = { ...stored.data as object, terms: originalTerms };
    const document = readPublishedOfferDocument(stored);
    expect(document?.terms).toEqual(originalTerms);
    expect(document?.terms).not.toEqual(getOfferPolicy('human_review').terms);
    document!.terms.push('Só a cópia retornada');
    expect(originalTerms).toHaveLength(1);
  });

  it('versão inválida ou expurgada não é reparada com defaults, rascunho ou colunas duplicadas', () => {
    const stored = row();
    for (const data of [null, {}, [], { ...stored.data as object, priceCents: 1 }, { ...stored.data as object, title: 'Título privado' },
      { ...stored.data as object, email: 'privado@example.test' }, { ...stored.data as object, terms: [] },
      { ...stored.data as object, policyVersion: 'política-desconhecida' }, { ...stored.data as object, details: null }]) {
      expect(readPublishedOfferDocument({ ...stored, data })).toBeNull();
    }
    expect(readPublishedOfferDocument({ ...stored, price_cents: '12345' as unknown as number })).toBeNull();
    expect(readPublishedOfferDocument({ ...stored, currency: 'USD' as 'BRL' })).toBeNull();
    expect(readPublishedOfferDocument({ ...stored, available_from: new Date() as unknown as string })).toBeNull();
    expect(readPublishedOfferDocument({ ...stored, service_type: 'private_lesson' })).toBeNull();
  });
});
