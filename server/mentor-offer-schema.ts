import { z } from 'zod';
import type { MarketplaceService } from './marketplace-access.js';

export type OfferService = MarketplaceService;
const bounds = (min: number, max: number) => Object.freeze({ min, max });
const listBounds = (maxItems: number, maxLength: number) => Object.freeze({ maxItems, maxLength });
export const OFFER_LIMITS = Object.freeze({
  title: bounds(2, 120), description: bounds(20, 3000), objectives: listBounds(8, 100),
  included: listBounds(10, 300), requiredInputs: listBounds(10, 300), excluded: listBounds(10, 300),
  languageMaxLength: 40, priceCents: bounds(1, 100_000_000), capacity: bounds(1, 100),
  privateLesson: Object.freeze({ durationMinutes: bounds(15, 180) }),
  humanReview: Object.freeze({ maxRecordingSeconds: bounds(30, 300), deliveryHours: bounds(1, 168) }),
  developmentMentoring: Object.freeze({ durationWeeks: bounds(1, 26), meetingCount: bounds(1, 24),
    meetingMinutes: bounds(15, 180), checkInsPerWeek: bounds(1, 7), responseBusinessDays: bounds(1, 10) }),
  maxNonArchivedOffers: 100, maxPageSize: 50,
});

export interface OfferIssue { path: string; message: string }
export interface OfferVisibilityIssue { code: string; message: string }
export class OfferContractError extends Error {
  constructor(public readonly statusCode: 400 | 409, message: string, public readonly issues: OfferIssue[] = []) {
    super(message); this.name = 'OfferContractError';
  }
}

const text = (max: number, min = 0) => z.string({ error: 'Informe um texto.' })
  .refine(value => !value.includes('\u0000'), { error: 'O texto contém um caractere nulo não permitido.' })
  .transform(value => value.normalize('NFC').trim())
  .pipe(z.string().min(min, { error: `Use pelo menos ${min} caracteres.` })
    .max(max, { error: `Use no máximo ${max} caracteres.` }));
const integer = ({ min, max }: { min: number; max: number }) => z.number({ error: 'Informe um número inteiro.' })
  .int({ error: 'Informe um número inteiro.' }).min(min, { error: `O mínimo é ${min}.` })
  .max(max, { error: `O máximo é ${max}.` });
const list = (limits: { maxItems: number; maxLength: number }, min = 0) =>
  z.array(text(limits.maxLength, 1), { error: 'Informe uma lista de textos.' })
    .min(min, { error: 'Inclua pelo menos um item.' }).max(limits.maxItems, { error: `Inclua no máximo ${limits.maxItems} itens.` })
    .refine(values => new Set(values).size === values.length, { error: 'Não repita itens na mesma lista.' });
const format = z.enum(['online', 'in_person'], { error: 'Selecione online ou presencial.' });
const media = z.array(z.enum(['audio', 'video']), { error: 'Selecione áudio ou vídeo.' }).max(2)
  .refine(values => new Set(values).size === values.length, { error: 'Não repita um tipo de mídia.' });

/** A calendar date, without a timezone or permissive Date rollover. PostgreSQL has no year zero. */
export const offerDateSchema = z.string().refine(value => {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 400 === 0 || year % 4 === 0 && year % 100 !== 0;
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}, { error: 'Informe uma data válida no formato AAAA-MM-DD.' });

const commonDraft = {
  title: text(OFFER_LIMITS.title.max), description: text(OFFER_LIMITS.description.max),
  objectives: list(OFFER_LIMITS.objectives), included: list(OFFER_LIMITS.included),
  requiredInputs: list(OFFER_LIMITS.requiredInputs), excluded: list(OFFER_LIMITS.excluded),
  language: text(OFFER_LIMITS.languageMaxLength), format,
  priceCents: integer(OFFER_LIMITS.priceCents).nullable(), capacity: integer(OFFER_LIMITS.capacity).nullable(),
  availableFrom: offerDateSchema.nullable(),
};
const commonComplete = {
  ...commonDraft, title: text(OFFER_LIMITS.title.max, OFFER_LIMITS.title.min),
  description: text(OFFER_LIMITS.description.max, OFFER_LIMITS.description.min),
  included: list(OFFER_LIMITS.included, 1), requiredInputs: list(OFFER_LIMITS.requiredInputs, 1),
  language: text(OFFER_LIMITS.languageMaxLength, 1),
  priceCents: integer(OFFER_LIMITS.priceCents), capacity: integer(OFFER_LIMITS.capacity),
};
const lessonFixed = { sessionCount: z.literal(1), recordingIncluded: z.literal(false) };
const reviewFixed = { fileCount: z.literal(1), clarificationRounds: z.literal(1),
  clarificationRequestHours: z.literal(48), clarificationResponseHours: z.literal(48) };
const lessonComplete = { ...lessonFixed, durationMinutes: integer(OFFER_LIMITS.privateLesson.durationMinutes) };
const reviewComplete = { ...reviewFixed, maxRecordingSeconds: integer(OFFER_LIMITS.humanReview.maxRecordingSeconds),
  deliveryHours: integer(OFFER_LIMITS.humanReview.deliveryHours), supportedMedia: media.min(1, { error: 'Selecione áudio ou vídeo.' }) };
const mentoringComplete = {
  durationWeeks: integer(OFFER_LIMITS.developmentMentoring.durationWeeks),
  meetingCount: integer(OFFER_LIMITS.developmentMentoring.meetingCount),
  meetingMinutes: integer(OFFER_LIMITS.developmentMentoring.meetingMinutes),
  checkInsPerWeek: integer(OFFER_LIMITS.developmentMentoring.checkInsPerWeek),
  responseBusinessDays: integer(OFFER_LIMITS.developmentMentoring.responseBusinessDays),
};
const lessonDraft = { ...lessonFixed, durationMinutes: lessonComplete.durationMinutes.nullable() };
const reviewDraft = { ...reviewFixed, maxRecordingSeconds: reviewComplete.maxRecordingSeconds.nullable(),
  deliveryHours: reviewComplete.deliveryHours.nullable(), supportedMedia: media };
const mentoringDraft = {
  durationWeeks: mentoringComplete.durationWeeks.nullable(), meetingCount: mentoringComplete.meetingCount.nullable(),
  meetingMinutes: mentoringComplete.meetingMinutes.nullable(), checkInsPerWeek: mentoringComplete.checkInsPerWeek.nullable(),
  responseBusinessDays: mentoringComplete.responseBusinessDays.nullable(),
};

export const offerDraftSchema = z.discriminatedUnion('serviceType', [
  z.object({ ...commonDraft, serviceType: z.literal('private_lesson'), details: z.object(lessonDraft).strict() }).strict(),
  z.object({ ...commonDraft, serviceType: z.literal('human_review'), format: z.literal('online'), details: z.object(reviewDraft).strict() }).strict(),
  z.object({ ...commonDraft, serviceType: z.literal('development_mentoring'), details: z.object(mentoringDraft).strict() }).strict(),
]);
const lessonPublishable = z.object({ ...commonComplete, serviceType: z.literal('private_lesson'), details: z.object(lessonComplete).strict() }).strict();
const reviewPublishable = z.object({ ...commonComplete, serviceType: z.literal('human_review'), format: z.literal('online'), details: z.object(reviewComplete).strict() }).strict();
const mentoringPublishable = z.object({ ...commonComplete, serviceType: z.literal('development_mentoring'), details: z.object(mentoringComplete).strict() }).strict();
export const publishableOfferSchema = z.discriminatedUnion('serviceType', [lessonPublishable, reviewPublishable, mentoringPublishable]);
export type OfferDraft = z.infer<typeof offerDraftSchema>;
export type PublishableOffer = z.infer<typeof publishableOfferSchema>;

// Keep historical versions here when introducing a new policy; never substitute current terms on read.
export const offerPolicyVersionSchema = z.enum(['marketplace-demo-v1']);
const termsSchema = z.array(text(1000, 1)).min(1).max(16);
const publication = { currency: z.literal('BRL'), policyVersion: offerPolicyVersionSchema, terms: termsSchema };
export const publishedOfferDocumentSchema = z.discriminatedUnion('serviceType', [
  lessonPublishable.extend(publication).strict(), reviewPublishable.extend(publication).strict(), mentoringPublishable.extend(publication).strict(),
]);
export type PublishedOfferDocument = z.infer<typeof publishedOfferDocumentSchema>;

function issuesOf(error: z.ZodError): OfferIssue[] {
  return error.issues.map(issue => ({ path: issue.path.map(String).join('.'),
    message: issue.code === 'unrecognized_keys' ? 'Remova os campos não permitidos.'
      : issue.code === 'invalid_union' ? 'Confira o tipo de serviço e seus campos.'
      : issue.code === 'invalid_value' ? 'Confira a condição permitida para este serviço.' : issue.message }));
}

export function normalizeOfferDraft(value: unknown): OfferDraft {
  const parsed = offerDraftSchema.safeParse(value);
  if (!parsed.success) throw new OfferContractError(400, 'Confira os dados da oferta.', issuesOf(parsed.error));
  return parsed.data;
}
export function offerPublicationIssues(value: unknown): OfferIssue[] {
  const parsed = publishableOfferSchema.safeParse(value);
  return parsed.success ? [] : issuesOf(parsed.error);
}

/** An explicit form suggestion. No price, selected language, date or publication is invented. */
export function newOfferDraft(serviceType: OfferService): OfferDraft {
  const common = { title: '', description: '', objectives: [], included: [], requiredInputs: [], excluded: [],
    language: '', format: 'online' as const, priceCents: null, capacity: 1, availableFrom: null };
  switch (serviceType) {
    case 'private_lesson': return { ...common, serviceType, details: { sessionCount: 1, durationMinutes: 50, recordingIncluded: false } };
    case 'human_review': return { ...common, serviceType, details: { fileCount: 1, maxRecordingSeconds: 300,
      supportedMedia: ['audio', 'video'], deliveryHours: 72, clarificationRounds: 1, clarificationRequestHours: 48, clarificationResponseHours: 48 } };
    case 'development_mentoring': return { ...common, serviceType, details: { durationWeeks: 4, meetingCount: 2,
      meetingMinutes: 50, checkInsPerWeek: 1, responseBusinessDays: 2 } };
    default: throw new OfferContractError(400, 'Selecione um tipo de serviço válido.');
  }
}

type CompatibleProfile = { serviceCapabilities: readonly OfferService[]; formats: readonly ('online' | 'in_person')[]; languages: readonly string[] };
export function normalizeOfferLanguage(value: string): string { return value.normalize('NFC').trim().toLocaleLowerCase('pt-BR'); }
/** Call only with the validated published professional snapshot, never a pending draft. */
export function offerProfileCompatibilityIssues(offer: Pick<OfferDraft, 'serviceType' | 'format' | 'language'>,
  profile: CompatibleProfile): OfferVisibilityIssue[] {
  const issues: OfferVisibilityIssue[] = [];
  if (!profile.serviceCapabilities.includes(offer.serviceType)) issues.push({ code: 'service_not_approved', message: 'O serviço não está no perfil profissional aprovado.' });
  if (!profile.formats.includes(offer.format)) issues.push({ code: 'format_not_approved', message: 'O formato não está no perfil profissional aprovado.' });
  if (!profile.languages.some(language => normalizeOfferLanguage(language) === normalizeOfferLanguage(offer.language))) {
    issues.push({ code: 'language_not_approved', message: 'O idioma não está no perfil profissional aprovado.' });
  }
  return issues;
}

export interface OfferVersionContentRow {
  service_type: OfferService; title: string; description: string; currency: 'BRL'; price_cents: number;
  language: string; format: 'online' | 'in_person'; capacity: number; available_from: string | null; data: unknown;
}
const versionDataSchema = z.object({ objectives: list(OFFER_LIMITS.objectives), included: list(OFFER_LIMITS.included, 1),
  requiredInputs: list(OFFER_LIMITS.requiredInputs, 1), excluded: list(OFFER_LIMITS.excluded), details: z.unknown(),
  policyVersion: offerPolicyVersionSchema, terms: termsSchema }).strict();

/** SQL must select available_from::text; stored terms have no fallback to today's policy or draft. */
export function readPublishedOfferDocument(row: OfferVersionContentRow): PublishedOfferDocument | null {
  const data = versionDataSchema.safeParse(row.data);
  if (!data.success) return null;
  const parsed = publishedOfferDocumentSchema.safeParse({ ...data.data, serviceType: row.service_type,
    title: row.title, description: row.description, currency: row.currency, priceCents: row.price_cents,
    language: row.language, format: row.format, capacity: row.capacity, availableFrom: row.available_from });
  return parsed.success ? parsed.data : null;
}
export function offerVersionContent(document: PublishedOfferDocument): Omit<OfferVersionContentRow, 'service_type'> {
  const result = publishedOfferDocumentSchema.safeParse(document);
  if (!result.success) throw new OfferContractError(400, 'A versão da oferta não é válida.', issuesOf(result.error));
  const value = result.data;
  return { title: value.title, description: value.description, currency: value.currency, price_cents: value.priceCents,
    language: value.language, format: value.format, capacity: value.capacity, available_from: value.availableFrom,
    data: { objectives: value.objectives, included: value.included, requiredInputs: value.requiredInputs,
      excluded: value.excluded, details: value.details, policyVersion: value.policyVersion, terms: value.terms } };
}
