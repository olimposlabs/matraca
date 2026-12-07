import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { withMarketplaceActor, type MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { MARKETPLACE_SERVICES, type MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import { MARKETPLACE_MATERIAL_NOTICE_VERSION, MarketplaceMaterialError, type MaterialKind, type MaterialReason } from './marketplace-material-contract.js';
import { withMarketplaceOrder, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import { offerProfileCompatibilityIssues, publishedOfferDocumentSchema, type PublishedOfferDocument } from './mentor-offer-schema.js';
import { isMarketplaceRecordingMimeType, marketplaceRecordingPurposes, materialResourceCompatibility } from './marketplace-material-policy.js';

export interface MaterialGrantRow {
  id: string; org_id: string; order_id: string; client_id: string; mentor_id: string;
  resource_type: MaterialKind; recording_id: string; evaluation_id: string | null; parent_grant_id: string | null;
  purpose: string; notice_version: string; granted_at: Date; resource_expires_at: Date; expires_at: Date;
  revoked_at: Date | null; revocation_reason: string | null; materials_revision: number;
}
export interface MaterialRecordingRow {
  id: string; created_at: Date; media_retired_at: Date | null; media_removed_at: Date | null;
  duration_us: string; has_audio: boolean; has_video: boolean; mime_type: string; byte_length: string;
  object_key: string; object_version_id: string | null; purpose: string;
}
export interface LoadedMaterialResource {
  kind: MaterialKind; recordingId: string; evaluationId: string | null; resourceExpiresAt: Date;
  recording: MaterialRecordingRow;
  reportMetadata: { id: string; status: string; created_at: Date; report_created_at: Date | null; report_removed_at: Date | null } | null;
  reason: MaterialReason | null;
}
export type MaterialAccessAction = 'metadata' | 'media' | 'report' | 'download' | 'export';
type AuditReason = 'scope_denied' | 'not_found' | 'consent_revoked' | 'grant_expired' | 'resource_expired'
  | 'resource_unavailable' | 'order_unavailable' | 'mentor_ineligible' | 'pair_blocked' | 'privacy_removed';
export interface MarketplaceMaterialAccess {
  scope: MarketplaceParticipantsScope; order: MarketplaceOrderRow; grant: MaterialGrantRow;
  parent: MaterialGrantRow | null; resource: LoadedMaterialResource; serverNow: Date; expiresAt: Date;
  document: PublishedOfferDocument;
}
const unavailable = (status: 403 | 404 = 403) => new MarketplaceMaterialError(status, 'Este material não está disponível para acesso.');
const addDays = (time: Date, days: number) => new Date(time.getTime() + days * 86400000);

/** Paid-service eligibility only: checkout deadlines and pending selection admission no longer apply. */
export async function materialOrderEligibility(client: PoolClient, scope: MarketplaceParticipantsScope,
  order: MarketplaceOrderRow, services: MarketplaceServiceAvailability, grantedAt?: Date, clock?: MarketplaceCalendarClock): Promise<{
    document: PublishedOfferDocument | null; serverNow: Date; reason: MaterialReason | null;
    grantDeadline: Date; canIssueGrant: boolean;
  }> {
  const row = (await client.query<{ status: string; document: unknown; content_removed_at: Date | null;
    server_now: Date; suspended: boolean; blocked: boolean; lesson_paused: boolean; lesson_accepted: boolean;
    program_grant_end: Date | null; program_accepted: boolean; program_paused: boolean }>(
    `SELECT p.status,d.document,d.content_removed_at,clock_timestamp() AS server_now,
      EXISTS(SELECT 1 FROM mentor_profile_events e WHERE e.org_id=$1 AND e.user_id=$3 AND e.action='suspend' AND e.created_at>=$4) AS suspended,
      EXISTS(SELECT 1 FROM marketplace_blocks b WHERE b.org_id=$1 AND (b.active OR b.updated_at>=$4)
        AND ((b.blocker_id,b.blocked_id)=($2,$3) OR (b.blocker_id,b.blocked_id)=($3,$2))) AS blocked,
      EXISTS(SELECT 1 FROM marketplace_private_lesson_cases c WHERE c.org_id=$1 AND c.order_id=$5) AS lesson_paused,
      EXISTS(SELECT 1 FROM marketplace_private_lessons l WHERE l.org_id=$1 AND l.order_id=$5 AND l.accepted_at IS NOT NULL) AS lesson_accepted,
      program.activity_ends_at AS program_grant_end, program.accepted_at IS NOT NULL AS program_accepted,
      EXISTS(SELECT 1 FROM marketplace_program_cases c WHERE c.org_id=$1 AND c.order_id=$5) AS program_paused
      FROM marketplace_payments p LEFT JOIN marketplace_order_documents d ON(d.org_id,d.order_id)=(p.org_id,p.order_id)
      LEFT JOIN marketplace_development_programs program ON(program.org_id,program.order_id)=(p.org_id,p.order_id)
      WHERE p.org_id=$1 AND p.order_id=$5`, [scope.orgId, scope.clientId, scope.mentorId, grantedAt ?? null, order.id])).rows[0];
  const isProgram = order.service_type === 'development_mentoring';
  const serverNow = isProgram && clock ? await clock(client)
    : row?.server_now ?? (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
  const grantDeadline = new Date(Math.min(order.content_expires_at.getTime(), row?.program_grant_end?.getTime() ?? Infinity));
  const parsed = publishedOfferDocumentSchema.safeParse(row?.document), document = parsed.success ? parsed.data : null;
  let reason: MaterialReason | null = null;
  if (!scope.partiesAvailable || !row || row.status !== 'approved' || order.status !== 'awaiting_inputs'
    || order.human_review_cancellation_pending_at || row.lesson_paused
    || isProgram && (!row.program_grant_end || row.program_accepted || row.program_paused)
    || order.source_removed_at || row.content_removed_at || grantDeadline <= serverNow || !document) reason = 'order_unavailable';
  else if (!services[order.service_type]) reason = 'service_unavailable';
  else if (!scope.clientActive) reason = 'client_unavailable';
  else if (!scope.mentorApproved || !scope.mentorProfile || row.suspended
    || offerProfileCompatibilityIssues(document, scope.mentorProfile).length) reason = 'mentor_unavailable';
  else if (scope.blocked || row.blocked) reason = 'pair_blocked';
  return { document, serverNow, reason, grantDeadline, canIssueGrant: !reason && !row?.lesson_accepted };
}

/** Caller has locked order/grants. lock:false is only for an owner's candidate metadata; never byte/report access or consent. */
export async function loadMarketplaceMaterialResource(client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
  resource: { kind: 'recording'; recordingId: string } | { kind: 'evaluation_report'; evaluationId: string },
  options: { write?: boolean; lock?: boolean } = {}): Promise<LoadedMaterialResource> {
  const lock = options.lock === false ? '' : options.write ? 'FOR UPDATE' : 'FOR SHARE';
  let recordingId: string;
  if (resource.kind === 'recording') recordingId = resource.recordingId;
  else {
    const lookup = (await client.query<{ recording_id: string }>('SELECT recording_id FROM evaluation_requests WHERE id=$1 AND org_id=$2 AND student_id=$3',
      [resource.evaluationId, scope.orgId, scope.clientId])).rows[0];
    if (!lookup) throw unavailable(404);
    recordingId = lookup.recording_id;
  }
  const recording = (await client.query<MaterialRecordingRow>(`SELECT id,created_at,media_retired_at,media_removed_at,duration_us,has_audio,has_video,
    mime_type,byte_length,object_key,object_version_id,purpose FROM recordings WHERE id=$1 AND org_id=$2 AND student_id=$3 ${lock}`,
  [recordingId, scope.orgId, scope.clientId])).rows[0];
  if (!recording) throw unavailable(404);
  let reportMetadata: LoadedMaterialResource['reportMetadata'] = null;
  if (resource.kind === 'evaluation_report') {
    const request = (await client.query<{ id: string; status: string; created_at: Date }>(`SELECT id,status,created_at FROM evaluation_requests
      WHERE id=$1 AND org_id=$2 AND student_id=$3 AND recording_id=$4 ${lock}`,
    [resource.evaluationId, scope.orgId, scope.clientId, recordingId])).rows[0];
    if (!request) throw unavailable(404);
    const result = (await client.query<{ created_at: Date; report_removed_at: Date | null }>(`SELECT created_at,report_removed_at FROM evaluation_results
      WHERE request_id=$1 AND org_id=$2 AND student_id=$3 ${lock}`, [resource.evaluationId, scope.orgId, scope.clientId])).rows[0];
    reportMetadata = { ...request, report_created_at: result?.created_at ?? null, report_removed_at: result?.report_removed_at ?? null };
  }
  const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
  const rawExpires = addDays(recording.created_at, 30);
  const resourceExpiresAt = resource.kind === 'recording' ? rawExpires : addDays(reportMetadata!.report_created_at ?? reportMetadata!.created_at, 365);
  let reason: MaterialReason | null = null;
  if (!marketplaceRecordingPurposes.some(purpose => purpose === recording.purpose) || recording.media_retired_at || recording.media_removed_at) reason = 'recording_unavailable';
  else if (rawExpires <= now || resourceExpiresAt <= now) reason = 'expired';
  else if (resource.kind === 'evaluation_report' && (reportMetadata?.status !== 'completed' || !reportMetadata.report_created_at || reportMetadata.report_removed_at)) reason = 'report_unavailable';
  const document = (await client.query<{ document: unknown }>('SELECT document FROM marketplace_order_documents WHERE org_id=$1 AND order_id=$2',
    [scope.orgId, order.id])).rows[0]?.document;
  const parsed = publishedOfferDocumentSchema.safeParse(document);
  if (!reason && (!recording.has_audio && !recording.has_video || !isMarketplaceRecordingMimeType(recording.mime_type))) reason = 'media_incompatible';
  if (!reason && parsed.success) reason = materialResourceCompatibility(parsed.data, recording);
  return { kind: resource.kind, recordingId, evaluationId: resource.kind === 'evaluation_report' ? resource.evaluationId : null,
    resourceExpiresAt, recording, reportMetadata, reason };
}

export async function recordMarketplaceMaterialAccess(client: PoolClient, actor: MarketplaceParticipantsScope['actor'],
  target: { orderId: string | null; grantId: string | null }, action: MaterialAccessAction,
  outcome: 'allowed' | 'denied' | 'unavailable', reason: AuditReason | null = null) {
  await client.query(`INSERT INTO marketplace_material_access_events
    (org_id,actor_org_id,actor_user_id,order_id,grant_id,action,outcome,reason,bucket)
    SELECT $1,$1,$2,$3,$4,$5,$6,$7,date_bin('10 minutes',clock_timestamp(),'2000-01-01T00:00:00Z')
    WHERE NOT EXISTS(SELECT 1 FROM users WHERE id=$2 AND privacy_erasure_started_at IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM orgs WHERE id=$1 AND privacy_erasure_started_at IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM marketplace_orders o JOIN users u ON u.id IN(o.client_id,o.mentor_id)
        WHERE o.id=$3 AND o.org_id=$1 AND u.privacy_erasure_started_at IS NOT NULL)
    ON CONFLICT DO NOTHING`, [actor.org.id, actor.user.id, target.orderId, target.grantId, action, outcome, reason]);
}
const auditReason = (reason: MaterialReason): AuditReason => reason === 'expired' ? 'grant_expired' : reason === 'revoked' ? 'consent_revoked'
  : reason === 'mentor_unavailable' ? 'mentor_ineligible' : reason === 'pair_blocked' ? 'pair_blocked'
    : ['order_unavailable', 'service_unavailable', 'client_unavailable'].includes(reason) ? 'order_unavailable' : 'resource_unavailable';

export type MarketplaceMaterialAccessResult = { ok: true; access: MarketplaceMaterialAccess }
  | { ok: false; grantId: string | null; reason: AuditReason; status: 403 | 404 };

/** SQL-only guard. The caller already holds participant/source/order locks; it may hold a service aggregate before grants. */
export async function readMarketplaceMaterialAccess(client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
  grantId: string, action: MaterialAccessAction, services: MarketplaceServiceAvailability = MARKETPLACE_SERVICES,
  clock?: MarketplaceCalendarClock): Promise<MarketplaceMaterialAccessResult> {
  let grant: MaterialGrantRow | undefined = undefined;
  const deny = (reason: AuditReason, status: 403 | 404 = 403): MarketplaceMaterialAccessResult => ({ ok: false, grantId: grant?.id ?? null, reason, status });
  if (scope.actorSide === 'operator') return deny('scope_denied');
  const initial = (await client.query<{ parent_grant_id: string | null }>('SELECT parent_grant_id FROM marketplace_material_grants WHERE id=$1 AND org_id=$2 AND order_id=$3',
    [grantId, scope.orgId, order.id])).rows[0];
  if (!initial) return deny('not_found', 404);
  const rows = (await client.query<MaterialGrantRow>(`SELECT * FROM marketplace_material_grants
    WHERE id=ANY($1::uuid[]) AND org_id=$2 AND order_id=$3 AND client_id=$4 AND mentor_id=$5 ORDER BY id FOR SHARE`,
  [[grantId, ...(initial.parent_grant_id ? [initial.parent_grant_id] : [])], scope.orgId, order.id, scope.clientId, scope.mentorId])).rows;
  grant = rows.find(row => row.id === grantId);
  if (!grant) return deny('not_found', 404);
  const parent = grant.parent_grant_id ? rows.find(row => row.id === grant!.parent_grant_id) ?? null : null;
  if (grant.resource_type === 'evaluation_report' && (!parent || parent.resource_type !== 'recording' || parent.recording_id !== grant.recording_id)) return deny('scope_denied');
  if (grant.notice_version !== MARKETPLACE_MATERIAL_NOTICE_VERSION || grant.purpose !== order.service_type) return deny('scope_denied');
  if (grant.revoked_at || parent?.revoked_at) return deny('consent_revoked');
  if ((action === 'media' || action === 'download') && grant.resource_type !== 'recording'
    || (action === 'report' || action === 'export') && grant.resource_type !== 'evaluation_report') return deny('scope_denied', 404);
  let resource: LoadedMaterialResource;
  try {
    resource = await loadMarketplaceMaterialResource(client, scope, order, grant.resource_type === 'recording'
      ? { kind: 'recording', recordingId: grant.recording_id } : { kind: 'evaluation_report', evaluationId: grant.evaluation_id! });
  } catch (error) {
    if (error instanceof MarketplaceMaterialError) return deny('not_found', 404);
    throw error;
  }
  const eligibility = await materialOrderEligibility(client, scope, order, services, parent?.granted_at ?? grant.granted_at, clock);
  if (eligibility.reason || !eligibility.document) return deny(auditReason(eligibility.reason ?? 'order_unavailable'));
  const expiresAt = new Date(Math.min(grant.expires_at.getTime(), parent?.expires_at.getTime() ?? Infinity,
    resource.resourceExpiresAt.getTime(), addDays(resource.recording.created_at, 30).getTime(), eligibility.grantDeadline.getTime()));
  if (expiresAt <= eligibility.serverNow) return deny('grant_expired');
  if (resource.reason) return deny(auditReason(resource.reason));
  return { ok: true, access: { scope, order, grant, parent, resource, serverNow: eligibility.serverNow, expiresAt, document: eligibility.document } };
}

export async function withMarketplaceMaterialAccess<T>(request: FastifyRequest,
  target: { orderId: string; grantId: string; action: MaterialAccessAction },
  run: (client: PoolClient, access: MarketplaceMaterialAccess) => Promise<T>,
  services: MarketplaceServiceAvailability = MARKETPLACE_SERVICES): Promise<T> {
  let recorded = false;
  try {
    const result = await withMarketplaceOrder(request, target.orderId, { write: false }, async (client, scope, order) => {
      const clock = request.server.marketplaceCalendarClock;
      const resolved = await readMarketplaceMaterialAccess(client, scope, order, target.grantId, target.action, services, clock);
      const deny = async (reason: AuditReason, status: 403 | 404 = 403) => {
        await recordMarketplaceMaterialAccess(client, scope.actor, { orderId: order.id, grantId: resolved.ok ? resolved.access.grant.id : resolved.grantId }, target.action, 'denied', reason);
        recorded = true; return { ok: false as const, error: unavailable(status) };
      };
      if (!resolved.ok) return deny(resolved.reason, resolved.status);
      const access = resolved.access, { grant, expiresAt } = access;
      const value = await run(client, access);
      await client.query('SAVEPOINT marketplace_material_audit');
      await recordMarketplaceMaterialAccess(client, scope.actor, { orderId: order.id, grantId: grant.id }, target.action, 'allowed');
      // Audit deduplication may wait on another transaction; a report must not leave after its deadline.
      const finishedAt = order.service_type === 'development_mentoring' ? await clock(client)
        : (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
      if (expiresAt <= finishedAt) {
        await client.query('ROLLBACK TO SAVEPOINT marketplace_material_audit');
        await client.query('RELEASE SAVEPOINT marketplace_material_audit');
        return deny('grant_expired');
      }
      await client.query('RELEASE SAVEPOINT marketplace_material_audit');
      recorded = true; return { ok: true as const, value };
    });
    if (!result.ok) throw result.error;
    return result.value;
  } catch (error) {
    if (!recorded && (error as { statusCode?: number }).statusCode && (error as { statusCode: number }).statusCode < 500) {
      await withMarketplaceActor(request, ['student', 'mentor'], (client, actor) => recordMarketplaceMaterialAccess(client, actor,
        { orderId: null, grantId: null }, target.action, 'denied', 'scope_denied')).catch(() => {});
    }
    throw error;
  }
}
