import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { marketplaceCurationAllowsSql } from './marketplace-curation-state.js';
import { identityContext } from './auth.js';
import {
  OFFER_LIMITS, offerDateSchema, offerProfileCompatibilityIssues, readPublishedOfferDocument,
  type OfferVersionContentRow, type PublishedOfferDocument,
} from './mentor-offer-schema.js';
import { MentorProfileError, publicMentorFromSnapshot, requirePublicHost } from './mentor-profiles.js';
import { MARKETPLACE_SERVICES, type MarketplaceServiceAvailability } from './marketplace-access.js';

export interface PublicOffer {
  id: string;
  version: number;
  mentor: { mentorId: string; displayName: string; avatarUrl: string | null };
  document: PublishedOfferDocument;
  canContract: boolean;
}

export interface OfferCatalogPage {
  offers: PublicOffer[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

type CatalogRow = OfferVersionContentRow & {
  id: string; version: number; mentor_id: string; profile_snapshot: unknown; avatar_available: boolean;
};

const queryInteger = (min: number, max: number) =>
  z.string().regex(/^\d{1,9}$/u).transform(Number).pipe(z.number().int().min(min).max(max));
const filterText = (max: number) => z.string().trim().min(1).max(max)
  .refine(value => !value.includes('\u0000')).transform(value => value.normalize('NFC'));
const format = z.enum(['online', 'in_person']);
const service = z.enum(['private_lesson', 'human_review', 'development_mentoring']);
const catalogueFilters = z.object({
  service: service.optional(),
  q: filterText(100).optional(),
  specialty: filterText(80).optional(),
  language: filterText(40).optional(),
  format: format.optional(),
  mentorId: z.uuid().optional(),
  minPriceCents: queryInteger(0, OFFER_LIMITS.priceCents.max).optional(),
  maxPriceCents: queryInteger(0, OFFER_LIMITS.priceCents.max).optional(),
  availableBy: offerDateSchema.optional(),
  maxDeliveryHours: queryInteger(OFFER_LIMITS.humanReview.deliveryHours.min, OFFER_LIMITS.humanReview.deliveryHours.max).optional(),
  sort: z.enum(['recent', 'price_asc', 'price_desc']).default('recent'),
  page: queryInteger(1, 1000).optional().transform(page => page ?? 1),
  pageSize: queryInteger(1, 50).optional().transform(size => size ?? 20),
}).strict().refine(
  input => input.minPriceCents === undefined || input.maxPriceCents === undefined || input.minPriceCents <= input.maxPriceCents,
).refine(input => !input.maxDeliveryHours || !input.service || input.service === 'human_review');

type CatalogFilters = z.infer<typeof catalogueFilters>;

const orderBy = {
  recent: 'v.created_at DESC,o.id',
  price_asc: 'v.price_cents ASC,v.created_at DESC,o.id',
  price_desc: 'v.price_cents DESC,v.created_at DESC,o.id',
} as const;

const publishedOffers = `
  SELECT o.id,o.service_type,o.mentor_id,v.version,v.title,v.description,v.currency,
    v.price_cents,v.language,v.format,v.capacity,v.available_from::text AS available_from,v.data,
    p.published AS profile_snapshot, EXISTS(
      SELECT 1 FROM mentor_assets m WHERE (m.id,m.org_id,m.user_id)=(p.published_avatar_asset_id,p.org_id,p.user_id)
        AND m.kind='avatar' AND m.retired_at IS NULL AND m.removed_at IS NULL
    ) AS avatar_available
  FROM mentor_offers o
  JOIN mentor_offer_versions v ON (v.offer_id,v.org_id,v.mentor_id,v.version)=(o.id,o.org_id,o.mentor_id,o.published_version)
  JOIN mentor_applications a ON (a.org_id,a.user_id)=(o.org_id,o.mentor_id)
  JOIN mentor_profiles p ON (p.org_id,p.user_id)=(a.org_id,a.user_id)
  JOIN users u ON (u.org_id,u.id)=(a.org_id,a.user_id)
  WHERE o.org_id=$1 AND o.status='published' AND a.status='approved' AND p.published IS NOT NULL
    AND u.status='active' AND u.archived_at IS NULL AND u.privacy_erasure_started_at IS NULL AND 'mentor'=ANY(u.roles)
    AND ${marketplaceCurationAllowsSql('profile','o.org_id','o.mentor_id')}
    AND ${marketplaceCurationAllowsSql('offer','o.org_id','o.id')}
    AND p.published->'serviceCapabilities' ? o.service_type
    AND p.published->'formats' ? v.format
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p.published->'languages')='array'
        THEN p.published->'languages' ELSE '[]'::jsonb END) AS language(value)
      WHERE lower(normalize(btrim(language.value)))=lower(normalize(btrim(v.language)))
    )`;

function publicOffer(row: CatalogRow, services: MarketplaceServiceAvailability): PublicOffer | null {
  const document = readPublishedOfferDocument(row);
  const mentor = publicMentorFromSnapshot(row.mentor_id, row.profile_snapshot, row.avatar_available);
  if (!document || !mentor || offerProfileCompatibilityIssues(document, mentor).length) return null;
  return {
    id: row.id,
    version: row.version,
    mentor: { mentorId: mentor.mentorId, displayName: mentor.displayName, avatarUrl: mentor.avatarUrl },
    document,
    canContract: services[document.serviceType],
  };
}

function missingOffer() { return new MentorProfileError(404, 'Oferta não encontrada.'); }

async function forPublicCatalog<T>(request: FastifyRequest, read: (client: PoolClient, orgId: string) => Promise<T>) {
  const context = identityContext(request);
  if (context.org.kind !== 'matraca') throw missingOffer();
  return request.server.db.transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))', [context.org.id]);
    await requirePublicHost(client, context.org.id, context.hostname);
    return read(client, context.org.id);
  });
}

async function listOffers(request: FastifyRequest, filters: CatalogFilters, services: MarketplaceServiceAvailability): Promise<OfferCatalogPage> {
  return forPublicCatalog(request, async (client, orgId) => {
    const { page, pageSize } = filters;
    const result = await client.query<CatalogRow>(`${publishedOffers}
      AND ($2::text IS NULL OR o.service_type=$2)
      AND ($3::text IS NULL OR strpos(lower(normalize(concat_ws(' ',v.title,v.description,v.data->'objectives',
        p.published->>'displayName',p.published->'specialties'))),lower($3))>0)
      AND ($4::text IS NULL OR EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p.published->'specialties')='array'
          THEN p.published->'specialties' ELSE '[]'::jsonb END) AS specialty(value)
        WHERE lower(normalize(specialty.value))=lower(normalize($4))))
      AND ($5::text IS NULL OR lower(normalize(v.language))=lower(normalize($5)))
      AND ($6::text IS NULL OR v.format=$6)
      AND ($7::uuid IS NULL OR o.mentor_id=$7)
      AND ($8::int IS NULL OR v.price_cents >= $8)
      AND ($9::int IS NULL OR v.price_cents <= $9)
      AND ($10::date IS NULL OR v.available_from <= $10)
      AND ($11::int IS NULL OR (o.service_type='human_review' AND CASE
        WHEN jsonb_typeof(v.data#>'{details,deliveryHours}')='number' THEN (v.data#>>'{details,deliveryHours}')::numeric <= $11
        ELSE false END))
      ORDER BY ${orderBy[filters.sort]} LIMIT $12 OFFSET $13`, [
      orgId, filters.service ?? null, filters.q ?? null, filters.specialty ?? null, filters.language ?? null,
      filters.format ?? null, filters.mentorId ?? null, filters.minPriceCents ?? null, filters.maxPriceCents ?? null,
      filters.availableBy ?? null, filters.maxDeliveryHours ?? null, pageSize + 1, (page - 1) * pageSize,
    ]);
    const offers = result.rows.slice(0, pageSize).map(row => publicOffer(row, services)).filter(offer => offer !== null);
    return { offers, page, pageSize, hasMore: result.rows.length > pageSize };
  });
}

export async function registerMentorOfferCatalog(app: FastifyInstance, services: MarketplaceServiceAvailability = MARKETPLACE_SERVICES) {
  app.get('/api/marketplace/offers', async request => {
    const filters = catalogueFilters.safeParse(request.query);
    if (!filters.success) throw new MentorProfileError(400, 'Confira os filtros do catálogo.');
    return listOffers(request, filters.data, services);
  });

  app.get('/api/marketplace/offers/:id', async request => {
    const params = z.object({ id: z.uuid() }).safeParse(request.params);
    if (!params.success) throw missingOffer();
    return forPublicCatalog(request, async (client, orgId) => {
      const row = (await client.query<CatalogRow>(`${publishedOffers} AND o.id=$2`, [orgId, params.data.id])).rows[0];
      const offer = row ? publicOffer(row, services) : null;
      if (!offer) throw missingOffer();
      return { offer };
    });
  });
}
