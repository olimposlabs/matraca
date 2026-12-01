import type { PoolClient } from 'pg';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import { withMarketplaceActor } from './marketplace-access-scope.js';
import { createMarketplaceCalendarClock, type MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import type {
  MarketplaceNotification, MarketplaceNotificationKind, MarketplaceNotificationPage,
  MarketplaceNotificationPreferences, MarketplaceNotificationSide,
} from './marketplace-notification-contract.js';

const path = '/api/marketplace/me/notifications';
const pageQuery = z.object({
  side: z.enum(['client', 'mentor']).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
}).strict();
const idPath = z.object({ id: z.uuid() }).strict();
const preferencesBody = z.object({ optionalReminders: z.boolean() }).strict();
const roles = ['student', 'mentor'] as const;

class MarketplaceNotificationError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 404, message: string) { super(message); }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new MarketplaceNotificationError(400, 'Confira os dados da consulta de notificações.');
  return result.data;
}

const missing = () => new MarketplaceNotificationError(404, 'Notificação não encontrada.');

type NotificationRow = {
  id: string;
  kind: MarketplaceNotificationKind;
  order_id: string | null;
  proposal_id: string | null;
  created_at: Date;
  due_at: Date;
  read_at: Date | null;
};

function view(row: NotificationRow): MarketplaceNotification {
  return {
    id: row.id, kind: row.kind, orderId: row.order_id, proposalId: row.proposal_id,
    createdAt: row.created_at.toISOString(), availableAt: row.due_at.toISOString(),
    readAt: row.read_at?.toISOString() ?? null,
  };
}

// A reminder becomes visible when due and while its booking is still confirmed.
const visible = 'n.org_id=$1 AND n.recipient_id=$2 AND n.eligible AND n.due_at<=$3 AND n.expires_at>$3'
  + ' AND (n.booking_id IS NULL OR ($4::boolean AND COALESCE(p.optional_reminders,true)))';
const preferenceJoin = 'LEFT JOIN marketplace_notification_preferences p ON (p.org_id,p.user_id)=(n.org_id,n.recipient_id)';

function withNotificationRecipient<T>(request: FastifyRequest, side: MarketplaceNotificationSide | undefined,
  run: (db: PoolClient, orgId: string, userId: string, viewer: MarketplaceNotificationSide) => Promise<T>) {
  return withMarketplaceActor(request, roles, async (db, actor) => {
    const viewer = side ?? (actor.user.roles.includes('student') ? 'client' : 'mentor');
    if (!actor.user.roles.includes(viewer === 'client' ? 'student' : 'mentor')) {
      throw new MarketplaceNotificationError(403, 'Use a área autorizada para consultar estas notificações.');
    }
    return run(db, actor.org.id, actor.user.id, viewer);
  });
}

export async function lockMarketplaceNotificationPreferenceTx(db: PoolClient, orgId: string, userId: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,84))', [orgId + ':' + userId]);
}

export async function enqueueMarketplaceNotificationTx(db: PoolClient, event: {
  orgId: string;
  recipientId: string;
  recipientSide: MarketplaceNotificationSide;
  kind: 'message_received';
  sourceKey: string;
  orderId?: string;
  proposalId?: string;
}) {
  await db.query(`SELECT marketplace_publish_notification($1,$2,$3,$4,$5,$6,$7,NULL,now,now)
    FROM (SELECT clock_timestamp() AS now) stamp`, [
    event.orgId, event.recipientId, event.recipientSide, event.kind, event.sourceKey,
    event.orderId ?? null, event.proposalId ?? null,
  ]);
}

export async function invalidateMarketplaceMessageNotificationTx(db: PoolClient, orgId: string, messageId: string) {
  await db.query(`UPDATE marketplace_notification_events SET invalidated_at=clock_timestamp()
    WHERE org_id=$1 AND kind='message_received' AND source_key=$2 AND invalidated_at IS NULL`, [orgId, messageId]);
}

export interface MarketplaceNotificationErasureScope {
  orderIds: readonly string[];
  proposalIds: readonly string[];
  orgId?: string | null;
  userId?: string | null;
}

export interface MarketplaceNotificationMailboxRef { orgId: string; id: string }

// Order/proposal removal also retires notices delivered to the counterparty.
const erasureWhere = `order_id=ANY($1::uuid[]) OR proposal_id=ANY($2::uuid[])
  OR ($3::uuid IS NOT NULL AND org_id=$3 AND ($4::uuid IS NULL OR recipient_id=$4))`;
const erasureParams = (scope: MarketplaceNotificationErasureScope) =>
  [scope.orderIds, scope.proposalIds, scope.orgId ?? null, scope.userId ?? null];

export async function listMarketplaceNotificationErasureTx(db: PoolClient, scope: MarketplaceNotificationErasureScope) {
  return (await db.query<MarketplaceNotificationMailboxRef>(`
    SELECT org_id AS "orgId",id FROM marketplace_notification_events WHERE ${erasureWhere} ORDER BY org_id,id`, erasureParams(scope))).rows;
}

export async function purgeMarketplaceNotificationEventsTx(db: PoolClient, scope: MarketplaceNotificationErasureScope) {
  await db.query('DELETE FROM marketplace_notification_events WHERE ' + erasureWhere, erasureParams(scope));
  if (scope.orgId) {
    await db.query(`DELETE FROM marketplace_notification_preferences
      WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2)`, [scope.orgId, scope.userId ?? null]);
  }
}

export async function registerMarketplaceNotifications(
  app: FastifyInstance, clock: MarketplaceCalendarClock = createMarketplaceCalendarClock(), remindersEnabled = true,
) {
  app.get(path, request => {
    const query = parse(pageQuery, request.query);
    return withNotificationRecipient(request, query.side, async (db, orgId, userId, side) => {
      const { page, pageSize } = query;
      const { rows } = await db.query<NotificationRow & { unread: number }>(`
        WITH visible AS (
          SELECT n.id,n.kind,n.order_id,n.proposal_id,n.created_at,n.due_at,n.read_at
          FROM marketplace_notification_context n ${preferenceJoin}
          WHERE ${visible} AND n.recipient_side=$5
        )
        SELECT item.*,counts.unread FROM (SELECT count(*) FILTER (WHERE read_at IS NULL)::int AS unread FROM visible) counts
        LEFT JOIN LATERAL (
          SELECT * FROM visible ORDER BY due_at DESC,id DESC LIMIT $6 OFFSET $7
        ) item ON true ORDER BY item.due_at DESC,item.id DESC`,
      [orgId, userId, await clock(db), remindersEnabled, side, pageSize + 1, (page - 1) * pageSize]);
      const notifications = rows.filter(row => row.id !== null);
      return {
        notifications: notifications.slice(0, pageSize).map(view), unreadCount: rows[0].unread,
        page, pageSize, hasMore: notifications.length > pageSize,
      } satisfies MarketplaceNotificationPage;
    });
  });

  app.post(path + '/:id/read', { bodyLimit: 2048 }, request => {
    assertMutation(request);
    const { id } = parse(idPath, request.params);
    return withMarketplaceActor(request, roles, async (db, actor) => {
      const { rows: [row] } = await db.query<{ read_at: Date }>(`UPDATE marketplace_notification_events event
        SET read_at=COALESCE(event.read_at,$3)
        FROM marketplace_notification_context n ${preferenceJoin}
        WHERE event.id=n.id AND ${visible} AND n.id=$5
        RETURNING event.read_at`, [actor.org.id, actor.user.id, await clock(db), remindersEnabled, id]);
      if (!row) throw missing();
      return { readAt: row.read_at.toISOString() };
    });
  });

  app.get(path + '/preferences', request => withMarketplaceActor(request, roles, async (db, actor) => {
    const { rows: [row] } = await db.query<{ optional_reminders: boolean }>(`
      SELECT optional_reminders FROM marketplace_notification_preferences WHERE org_id=$1 AND user_id=$2`,
    [actor.org.id, actor.user.id]);
    return { optionalReminders: row?.optional_reminders ?? true } satisfies MarketplaceNotificationPreferences;
  }));

  app.put(path + '/preferences', { bodyLimit: 2048 }, request => {
    assertMutation(request);
    const options = parse(preferencesBody, request.body);
    return withMarketplaceActor(request, roles, async (db, actor) => {
      await lockMarketplaceNotificationPreferenceTx(db, actor.org.id, actor.user.id);
      await db.query(`INSERT INTO marketplace_notification_preferences(org_id,user_id,optional_reminders) VALUES($1,$2,$3)
        ON CONFLICT (org_id,user_id) DO UPDATE SET optional_reminders=EXCLUDED.optional_reminders`,
      [actor.org.id, actor.user.id, options.optionalReminders]);
      return options satisfies MarketplaceNotificationPreferences;
    });
  });
}
