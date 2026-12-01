import type { PoolClient } from 'pg';
import type { MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { consumeMarketplaceAction, MarketplaceInteractionError } from './marketplace-action-limits.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import { MARKETPLACE_INTERACTION_LIMITS, type ConversationAccess } from './marketplace-conversation-contract.js';
import {
  interactionConflict, interactionFingerprint, interactionUnavailable,
} from './marketplace-conversations.js';
import { readMarketplaceMaterialAccess } from './marketplace-material-access.js';
import { enqueueMarketplaceNotificationTx } from './marketplace-notifications.js';
import type {
  MarketplaceOrderConversationMessage, MarketplaceOrderConversationPage, MarketplaceOrderConversationReadState,
  MarketplaceOrderMessageAttachment, MarketplaceOrderMessageCreate,
} from './marketplace-order-conversation-contract.js';
import type { MarketplaceOrderRow } from './marketplace-order-scope.js';

export interface MarketplaceOrderConversationRuntime {
  services: MarketplaceServiceAvailability;
  clock: MarketplaceCalendarClock;
}

interface MessageRow {
  id: string;
  sender_id: string;
  body: string | null;
  body_removed_at: Date | null;
  hidden_at: Date | null;
  created_at: Date;
  origin: 'proposal' | 'order';
  revision: number | null;
  proposal_version: number | null;
  grant_id: string | null;
  had_grant: boolean;
  fingerprint: string | null;
}

const orderMessageColumns = `id,sender_id,body,body_removed_at,hidden_at,created_at,'order' AS origin,
  revision,NULL::integer AS proposal_version,grant_id,had_grant,fingerprint`;
const emptyState: MarketplaceOrderConversationReadState = { revision: 0, readRevision: null, unreadCount: 0 };

export async function readMarketplaceOrderConversationAccessTx(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
  runtime: MarketplaceOrderConversationRuntime,
): Promise<ConversationAccess> {
  const peerId = scope.actorSide === 'client' ? scope.mentorId : scope.clientId;
  const data = (await client.query<{
    doc_available: boolean; payment_status: string; program_closes_at: Date | null; cancellation_pending: boolean;
    own_block_active: boolean | null; own_block_revision: number | null;
  }>(`
    SELECT d.document IS NOT NULL AND d.content_removed_at IS NULL AS doc_available,p.status AS payment_status,
      program.closes_at AS program_closes_at,b.active AS own_block_active,b.revision AS own_block_revision,
      EXISTS(SELECT 1 FROM marketplace_private_lesson_cases c
        WHERE (c.org_id,c.order_id)=(p.org_id,p.order_id) AND c.reason IN ('late_cancellation','privacy_removed'))
      OR EXISTS(SELECT 1 FROM marketplace_program_cases c
        WHERE (c.org_id,c.order_id)=(p.org_id,p.order_id) AND c.reason IN ('cancellation_requested','privacy_removed')) AS cancellation_pending
    FROM marketplace_payments p
    LEFT JOIN marketplace_order_documents d ON (d.org_id,d.order_id)=(p.org_id,p.order_id)
    LEFT JOIN marketplace_development_programs program ON (program.org_id,program.order_id)=(p.org_id,p.order_id)
    LEFT JOIN marketplace_blocks b ON b.org_id=p.org_id AND b.blocker_id=$3 AND b.blocked_id=$4
    WHERE p.org_id=$1 AND p.order_id=$2`, [scope.orgId, order.id, scope.actor.user.id, peerId])).rows[0];
  const now = await runtime.clock(client);
  const activeActor = scope.actorSide === 'client' ? scope.clientActive : scope.actorSide === 'mentor' && scope.mentorApproved;
  const canRead = activeActor && scope.partiesAvailable && !!order.contracted_at && !order.source_removed_at
    && order.content_expires_at > now && !!data?.doc_available;
  const canSend = canRead && scope.clientActive && scope.mentorApproved && !scope.blocked && runtime.services[order.service_type]
    && order.status === 'awaiting_inputs' && data?.payment_status === 'approved'
    && !order.human_review_cancellation_pending_at && !data.cancellation_pending
    && (order.service_type !== 'development_mentoring' || !!data.program_closes_at && data.program_closes_at > now);
  return {
    canRead, canSend, canReport: canRead, canBlock: canRead,
    ownBlockActive: data?.own_block_active ?? false, ownBlockRevision: data?.own_block_revision ?? 0,
    reason: canSend ? null : 'interaction_unavailable',
  };
}

async function threadRevision(client: PoolClient, order: MarketplaceOrderRow): Promise<number> {
  return (await client.query<{ revision: number }>(`
    SELECT COALESCE(max(revision),0) AS revision FROM marketplace_order_messages WHERE org_id=$1 AND order_id=$2`,
  [order.org_id, order.id])).rows[0].revision;
}

async function readState(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
): Promise<MarketplaceOrderConversationReadState> {
  return (await client.query<MarketplaceOrderConversationReadState>(`
    WITH mark AS (
      SELECT last_read_revision FROM marketplace_order_conversation_reads WHERE org_id=$1 AND order_id=$2 AND reader_id=$3
    )
    SELECT COALESCE(max(m.revision),0) AS revision,(SELECT last_read_revision FROM mark) AS "readRevision",
      (count(*) FILTER(WHERE m.sender_id<>$3 AND m.revision>COALESCE((SELECT last_read_revision FROM mark),0)
        AND m.hidden_at IS NULL AND m.body_removed_at IS NULL)
      + CASE WHEN EXISTS(SELECT 1 FROM mark) THEN 0 ELSE (
        SELECT count(*) FROM marketplace_messages
        WHERE org_id=$1 AND proposal_id=$4 AND proposal_version=$5 AND created_at<=$6 AND sender_id<>$3
          AND hidden_at IS NULL AND body_removed_at IS NULL
      ) END)::int AS "unreadCount"
    FROM marketplace_order_messages m WHERE m.org_id=$1 AND m.order_id=$2`,
  [scope.orgId, order.id, scope.actor.user.id, order.proposal_id, order.proposal_version, order.contracted_at])).rows[0];
}

async function attachmentView(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
  grantId: string, runtime: MarketplaceOrderConversationRuntime,
): Promise<MarketplaceOrderMessageAttachment> {
  const result = await readMarketplaceMaterialAccess(client, scope, order, grantId, 'metadata', runtime.services, runtime.clock);
  return result.ok ? { state: 'available', grantId, kind: result.access.grant.resource_type } : { state: 'unavailable' };
}

async function messageView(
  row: MessageRow, scope: MarketplaceParticipantsScope,
  resolveGrant: (id: string) => Promise<MarketplaceOrderMessageAttachment>,
): Promise<MarketplaceOrderConversationMessage> {
  const contentState = row.body_removed_at ? 'removed' : row.hidden_at ? 'hidden' : 'visible';
  const sender = row.sender_id === scope.actor.user.id ? 'you' : row.sender_id === scope.clientId ? 'client' : 'mentor';
  let attachment: MarketplaceOrderMessageAttachment | null = null;
  if (contentState === 'visible' && row.had_grant) {
    attachment = row.grant_id ? await resolveGrant(row.grant_id) : { state: 'unavailable' };
  }
  return {
    id: row.id, origin: row.origin, revision: row.revision, proposalVersion: row.proposal_version, sender,
    senderLabel: sender === 'you' ? 'Você' : sender === 'client' ? 'Cliente deste pedido' : scope.mentorProfile?.displayName ?? 'Mentor',
    body: contentState === 'visible' ? row.body : null, contentState, createdAt: row.created_at.toISOString(), attachment,
  };
}

export async function readMarketplaceOrderConversationTx(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, page: { page: number; pageSize: number },
  runtime: MarketplaceOrderConversationRuntime,
): Promise<MarketplaceOrderConversationPage> {
  const access = await readMarketplaceOrderConversationAccessTx(client, scope, order, runtime);
  if (!access.canRead) return { ...page, ...emptyState, access, messages: [], hasMore: false };
  const stats = await readState(client, scope, order);
  const rows = (await client.query<MessageRow>(`
    SELECT * FROM (
      SELECT ${orderMessageColumns} FROM marketplace_order_messages WHERE org_id=$1 AND order_id=$2
      UNION ALL
      SELECT id,sender_id,body,body_removed_at,hidden_at,created_at,'proposal' AS origin,NULL::integer AS revision,
        proposal_version,NULL::uuid AS grant_id,false AS had_grant,NULL::text AS fingerprint
      FROM marketplace_messages WHERE org_id=$1 AND proposal_id=$3 AND proposal_version=$4 AND created_at<=$5
    ) history ORDER BY (origin='order') DESC,revision DESC NULLS LAST,created_at DESC,id DESC LIMIT $6 OFFSET $7`,
  [scope.orgId, order.id, order.proposal_id, order.proposal_version, order.contracted_at, page.pageSize + 1,
    (page.page - 1) * page.pageSize])).rows;
  const grants = new Map<string, MarketplaceOrderMessageAttachment>();
  const messages: MarketplaceOrderConversationMessage[] = [];
  for (const row of rows.slice(0, page.pageSize)) {
    messages.push(await messageView(row, scope, async (grantId) => {
      const known = grants.get(grantId);
      if (known) return known;
      const result = await attachmentView(client, scope, order, grantId, runtime);
      grants.set(grantId, result);
      return result;
    }));
  }
  // Referenced resources can wait on unrelated orders. Recheck the horizon before disclosing the page.
  const currentAccess = grants.size ? await readMarketplaceOrderConversationAccessTx(client, scope, order, runtime) : access;
  if (!currentAccess.canRead) return { ...page, ...emptyState, access: currentAccess, messages: [], hasMore: false };
  return { ...page, ...stats, access: currentAccess, messages, hasMore: rows.length > page.pageSize };
}

export async function sendMarketplaceOrderMessageTx(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, input: MarketplaceOrderMessageCreate,
  runtime: MarketplaceOrderConversationRuntime,
) {
  const access = await readMarketplaceOrderConversationAccessTx(client, scope, order, runtime);
  if (!access.canRead) throw interactionUnavailable();
  const fingerprint = interactionFingerprint({ orderId: order.id, ...input, clientKey: undefined });
  const who = scope.actor.user.id;
  const previous = (await client.query<MessageRow>(`
    SELECT ${orderMessageColumns} FROM marketplace_order_messages WHERE org_id=$1 AND order_id=$2 AND sender_id=$3 AND client_key=$4`,
  [scope.orgId, order.id, who, input.clientKey])).rows[0];
  const resolveGrant = (id: string) => attachmentView(client, scope, order, id, runtime);
  const revision = await threadRevision(client, order);
  if (previous) {
    if (previous.fingerprint !== fingerprint) throw interactionConflict();
    const message = await messageView(previous, scope, resolveGrant);
    const currentAccess = message.attachment ? await readMarketplaceOrderConversationAccessTx(client, scope, order, runtime) : access;
    if (!currentAccess.canRead) throw interactionUnavailable();
    return { created: false, message, access: currentAccess, revision };
  }
  if (!access.canSend) throw interactionUnavailable();
  if (revision !== input.expectedRevision) throw interactionConflict();
  if (revision >= MARKETPLACE_INTERACTION_LIMITS.messagesPerProposal) {
    throw new MarketplaceInteractionError(429, 'Esta conversa atingiu o limite de mensagens.');
  }
  await consumeMarketplaceAction(client, scope.orgId, who, 'message_send', 'account', MARKETPLACE_INTERACTION_LIMITS.messagesPerAccount, 900);
  await consumeMarketplaceAction(client, scope.orgId, who, 'message_send', order.id, MARKETPLACE_INTERACTION_LIMITS.messagesPerConversation, 900);
  const currentAccess = await readMarketplaceOrderConversationAccessTx(client, scope, order, runtime);
  if (!currentAccess.canSend) throw interactionUnavailable();
  const attachment = input.grantId ? await resolveGrant(input.grantId) : null;
  if (attachment?.state === 'unavailable') throw new MarketplaceInteractionError(403, 'O material indicado está indisponível neste pedido.');

  const row = (await client.query<MessageRow>(`
    INSERT INTO marketplace_order_messages(org_id,order_id,client_id,mentor_id,sender_id,revision,body,grant_id,had_grant,client_key,fingerprint)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${orderMessageColumns}`,
  [scope.orgId, order.id, scope.clientId, scope.mentorId, who, revision + 1, input.body, input.grantId ?? null,
    !!input.grantId, input.clientKey, fingerprint])).rows[0];
  await enqueueMarketplaceNotificationTx(client, {
    orgId: scope.orgId, recipientId: scope.actorSide === 'client' ? scope.mentorId : scope.clientId,
    recipientSide: scope.actorSide === 'client' ? 'mentor' : 'client', kind: 'message_received', sourceKey: row.id, orderId: order.id,
  });
  const message = await messageView(row, scope, async () => attachment ?? { state: 'unavailable' });
  return { created: true, message, access: currentAccess, revision: revision + 1 };
}

export async function markMarketplaceOrderConversationReadTx(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, throughRevision: number,
  runtime: MarketplaceOrderConversationRuntime,
): Promise<MarketplaceOrderConversationReadState> {
  if (!(await readMarketplaceOrderConversationAccessTx(client, scope, order, runtime)).canRead) throw interactionUnavailable();
  if (throughRevision > await threadRevision(client, order)) throw interactionConflict();
  await client.query(`
    INSERT INTO marketplace_order_conversation_reads(org_id,order_id,client_id,mentor_id,reader_id,last_read_revision)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(org_id,order_id,reader_id) DO UPDATE
    SET last_read_revision=EXCLUDED.last_read_revision,updated_at=clock_timestamp()
    WHERE marketplace_order_conversation_reads.last_read_revision<EXCLUDED.last_read_revision`,
  [scope.orgId, order.id, scope.clientId, scope.mentorId, scope.actor.user.id, throughRevision]);
  return readState(client, scope, order);
}

export async function changeMarketplaceOrderConversationBlockTx(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
  input: { active: boolean; expectedBlockRevision: number }, runtime: MarketplaceOrderConversationRuntime,
): Promise<{ access: ConversationAccess }> {
  const access = await readMarketplaceOrderConversationAccessTx(client, scope, order, runtime);
  if (!access.canBlock) throw interactionUnavailable();
  if (access.ownBlockActive === input.active) return { access };
  if (access.ownBlockRevision !== input.expectedBlockRevision) throw interactionConflict();
  const peerId = scope.actorSide === 'client' ? scope.mentorId : scope.clientId;
  const actorId = scope.actor.user.id;
  await consumeMarketplaceAction(client, scope.orgId, actorId, 'block_change', 'account', MARKETPLACE_INTERACTION_LIMITS.blockChanges, 900);
  if (!(await readMarketplaceOrderConversationAccessTx(client, scope, order, runtime)).canBlock) throw interactionUnavailable();
  // The pair lock also guards selection admission. Historical blocks invalidate reservations without locking other requests.
  await client.query(`
    INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active) VALUES($1,$2,$3,$4)
    ON CONFLICT(org_id,blocker_id,blocked_id) DO UPDATE SET
      active=EXCLUDED.active,revision=marketplace_blocks.revision+1,updated_at=clock_timestamp()`,
  [scope.orgId, actorId, peerId, input.active]);
  const blocked = input.active || !!(await client.query(`
    SELECT 1 FROM marketplace_blocks WHERE org_id=$1 AND blocker_id=$2 AND blocked_id=$3 AND active`,
  [scope.orgId, peerId, actorId])).rowCount;
  return { access: await readMarketplaceOrderConversationAccessTx(client, { ...scope, blocked }, order, runtime) };
}
