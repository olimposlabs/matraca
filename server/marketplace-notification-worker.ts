import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, link, mkdir, open, rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PoolClient } from 'pg';
import { mailboxRoot } from './auth.js';
import type { Database } from './db.js';
import { createMarketplaceCalendarClock, type MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import type { MarketplaceNotificationKind } from './marketplace-notification-contract.js';
import {
  lockMarketplaceNotificationPreferenceTx, type MarketplaceNotificationMailboxRef,
} from './marketplace-notifications.js';

const attemptLimit = 4;
const leaseMs = 30_000;
const cleanupRetryMs = 60_000;
const defaultClock = createMarketplaceCalendarClock();

type WorkerOptions = { clock?: MarketplaceCalendarClock; remindersEnabled?: boolean };
type Claim = { org_id: string; event_id: string; lease_token: string; attempts: number; cleanup_only: boolean };
type Scope = { client_id: string; mentor_id: string; order_id: string | null; proposal_id: string | null };

export function marketplaceNotificationMailboxPaths(storageRoot: string, ref: MarketplaceNotificationMailboxRef) {
  const path = join(mailboxRoot(storageRoot), ref.orgId, ref.id + '.json');
  return [path, path + '.pending'] as const;
}

async function removeLocalMail(storageRoot: string, ref: MarketplaceNotificationMailboxRef) {
  const outcomes = await Promise.allSettled(marketplaceNotificationMailboxPaths(storageRoot, ref).map(path => unlink(path)));
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled') continue;
    const code = (outcome.reason as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw outcome.reason;
  }
}

type LocalMail = MarketplaceNotificationMailboxRef & {
  userId: string;
  to: string;
  kind: MarketplaceNotificationKind;
  createdAt: string;
  expiresAt: string;
  subject: string;
  purpose: 'marketplace_notification';
};

async function writeLocalMail(storageRoot: string, mail: LocalMail, canPublish: () => Promise<boolean>): Promise<boolean> {
  const [path, temporary] = marketplaceNotificationMailboxPaths(storageRoot, mail);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(mailboxRoot(storageRoot), 0o700);
  await chmod(dirname(path), 0o700);
  await rm(temporary, { force: true });
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(mail) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!await canPublish()) return false;
    try {
      // Publish a complete file atomically. A recovered lease may see an already published copy.
      await link(temporary, path);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
      const receipt = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const existing = JSON.parse(await receipt.readFile('utf8')) as Partial<LocalMail>;
        if (existing.id !== mail.id || existing.orgId !== mail.orgId || existing.userId !== mail.userId
          || existing.kind !== mail.kind || existing.purpose !== mail.purpose) throw cause;
      } finally {
        await receipt.close();
      }
    }
    return true;
  } finally {
    await rm(temporary, { force: true });
  }
}

async function claimJob(db: Database, clock: MarketplaceCalendarClock): Promise<Claim | undefined> {
  return db.transaction(async client => {
    const now = await clock(client);
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const { rows: [claimed] } = await client.query<Claim>(`WITH next AS (
      SELECT org_id,event_id,attempts FROM marketplace_notification_deliveries
      WHERE state IN ('queued','leased') AND available_at<=$1
      ORDER BY available_at,event_id FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE marketplace_notification_deliveries d
    SET state='leased',attempts=LEAST(next.attempts+1,$4::integer),
      available_at=$2,lease_until=$2,lease_token=$3
    FROM next WHERE (d.org_id,d.event_id)=(next.org_id,next.event_id)
    RETURNING d.org_id,d.event_id,d.lease_token,d.attempts,next.attempts>=$4::integer AS cleanup_only`,
    [now, leaseUntil, randomUUID(), attemptLimit]);
    return claimed;
  });
}

async function lockNotificationContext(client: PoolClient, event: MarketplaceNotificationMailboxRef, scope: Scope) {
  // Match marketplace participant lock order so an erasure, suspension or block wins before a new delivery.
  await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))', [event.orgId]);
  await client.query('SELECT id FROM orgs WHERE id=$1 FOR SHARE', [event.orgId]);
  await client.query('SELECT id FROM users WHERE org_id=$1 AND id=ANY($2) ORDER BY id FOR SHARE',
    [event.orgId, [scope.client_id, scope.mentor_id]]);
  await client.query('SELECT user_id FROM mentor_applications WHERE (org_id,user_id)=($1,$2) FOR SHARE',
    [event.orgId, scope.mentor_id]);
  const pair = [scope.client_id, scope.mentor_id].sort().join(':');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,41))', [event.orgId + ':' + pair]);
  if (scope.order_id) {
    await client.query('SELECT id FROM marketplace_orders WHERE (org_id,id)=($1,$2) FOR SHARE', [event.orgId, scope.order_id]);
  } else {
    await client.query('SELECT id FROM marketplace_proposals WHERE (org_id,id)=($1,$2) FOR SHARE', [event.orgId, scope.proposal_id]);
  }
}

async function deliverJob(db: Database, storageRoot: string, claim: Claim, clock: MarketplaceCalendarClock, remindersEnabled: boolean) {
  const ref = { orgId: claim.org_id, id: claim.event_id };
  await db.transaction(async client => {
    const { rows: [scope] } = await client.query<Scope>(`SELECT client_id,mentor_id,order_id,proposal_id
      FROM marketplace_notification_context WHERE (org_id,id)=($1,$2)`, [ref.orgId, ref.id]);
    if (scope) await lockNotificationContext(client, ref, scope);
    const { rows: [event] } = await client.query<{ recipient_id: string; booking_id: string | null }>(`
      SELECT recipient_id,booking_id FROM marketplace_notification_events WHERE (org_id,id)=($1,$2) FOR SHARE`,
    [ref.orgId, ref.id]);
    if (!event) return;
    const { rows: [lease] } = await client.query<{ lease_until: Date }>(`SELECT lease_until FROM marketplace_notification_deliveries
      WHERE (org_id,event_id)=($1,$2) AND state='leased' AND lease_token=$3 FOR UPDATE`, [ref.orgId, ref.id, claim.lease_token]);
    if (!lease) return;

    if (event.booking_id) await lockMarketplaceNotificationPreferenceTx(client, ref.orgId, event.recipient_id);
    const now = await clock(client);
    if (lease.lease_until <= now) return;
    const { rows: [notice] } = await client.query<{
      email: string;
      expires_at: Date;
      kind: MarketplaceNotificationKind;
    }>(`SELECT u.email,n.expires_at,n.kind FROM marketplace_notification_context n
      JOIN users u ON (u.org_id,u.id)=(n.org_id,n.recipient_id)
      LEFT JOIN marketplace_notification_preferences p ON (p.org_id,p.user_id)=(n.org_id,n.recipient_id)
      WHERE (n.org_id,n.id)=($1,$2) AND n.eligible AND n.due_at<=$3 AND n.expires_at>$3
        AND (n.booking_id IS NULL OR ($4::boolean AND COALESCE(p.optional_reminders,true)))`,
    [ref.orgId, ref.id, now, remindersEnabled]);
    const delivered = notice && await writeLocalMail(storageRoot, {
      ...ref, userId: event.recipient_id, to: notice.email, kind: notice.kind, createdAt: now.toISOString(),
      expiresAt: notice.expires_at.toISOString(), purpose: 'marketplace_notification', subject: 'Nova notificação no Matraca',
    }, async () => (await clock(client)) < notice.expires_at);
    if (!delivered) await removeLocalMail(storageRoot, ref);
    await client.query(`UPDATE marketplace_notification_deliveries
      SET state=$3,available_at=$4,lease_token=NULL,lease_until=NULL WHERE (org_id,event_id)=($1,$2)`,
    [ref.orgId, ref.id, delivered ? 'delivered' : 'discarded', delivered ? notice.expires_at : now]);
  });
}

async function retireLocalMail(db: Database, storageRoot: string, clock: MarketplaceCalendarClock): Promise<boolean> {
  return db.transaction(async client => {
    const now = await clock(client);
    const { rows: [event] } = await client.query<MarketplaceNotificationMailboxRef>(`
      SELECT e.org_id AS "orgId",e.id FROM marketplace_notification_events e
      JOIN marketplace_notification_deliveries d ON (d.org_id,d.event_id)=(e.org_id,e.id)
      WHERE d.state='delivered' AND (d.available_at<=$1 OR e.invalidated_at IS NOT NULL)
      ORDER BY d.available_at,e.id FOR SHARE OF e SKIP LOCKED LIMIT 1`, [now]);
    if (!event) return false;
    const { rowCount } = await client.query(`UPDATE marketplace_notification_deliveries SET state='retired'
      WHERE (org_id,event_id)=($1,$2) AND state='delivered'`, [event.orgId, event.id]);
    if (rowCount === 0) return false;
    await removeLocalMail(storageRoot, event);
    return true;
  });
}

async function recoverFailedJob(db: Database, storageRoot: string, claim: Claim, clock: MarketplaceCalendarClock) {
  const ref = { orgId: claim.org_id, id: claim.event_id };
  const lease = [ref.orgId, ref.id, claim.lease_token];
  await db.transaction(async client => {
    if (claim.attempts < attemptLimit) {
      const now = await clock(client);
      const retryAt = new Date(now.getTime() + (2 ** (claim.attempts - 1)) * 1000);
      await client.query(`UPDATE marketplace_notification_deliveries
        SET state='queued',available_at=$4,lease_token=NULL,lease_until=NULL
        WHERE (org_id,event_id)=($1,$2) AND state='leased' AND lease_token=$3`, [...lease, retryAt]);
      return;
    }

    // An interrupted final publication can leave both paths. Only the current lease may unlink them.
    const locked = await client.query(`SELECT event_id FROM marketplace_notification_deliveries
      WHERE (org_id,event_id)=($1,$2) AND state='leased' AND lease_token=$3 FOR UPDATE`, lease);
    if (!locked.rowCount) return;
    try {
      await removeLocalMail(storageRoot, ref);
    } catch {
      const now = await clock(client);
      const retryAt = new Date(now.getTime() + cleanupRetryMs);
      await client.query(`UPDATE marketplace_notification_deliveries SET available_at=$4,lease_until=$4
        WHERE (org_id,event_id)=($1,$2) AND lease_token=$3`, [...lease, retryAt]);
      return;
    }
    await client.query(`UPDATE marketplace_notification_deliveries
      SET state='failed',lease_token=NULL,lease_until=NULL
      WHERE (org_id,event_id)=($1,$2) AND lease_token=$3`, lease);
  });
}

export async function runMarketplaceNotificationJob(
  db: Database, storageRoot: string, { clock = defaultClock, remindersEnabled = true }: WorkerOptions = {},
): Promise<boolean> {
  const claim = await claimJob(db, clock);
  if (!claim) return retireLocalMail(db, storageRoot, clock);
  if (claim.cleanup_only) {
    await recoverFailedJob(db, storageRoot, claim, clock);
    return true;
  }
  try {
    await deliverJob(db, storageRoot, claim, clock, remindersEnabled);
  } catch {
    await recoverFailedJob(db, storageRoot, claim, clock);
  }
  return true;
}

export function startMarketplaceNotificationWorker(db: Database, storageRoot: string, options?: WorkerOptions) {
  let stopped = false;
  let current: Promise<unknown> | undefined;
  let next: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    if (stopped) return;
    current = runMarketplaceNotificationJob(db, storageRoot, options)
      .catch(() => {
        process.stderr.write('A fila local de notificações retomará o processamento no próximo ciclo.\n');
        return false;
      })
      .then(processed => { if (!stopped) next = setTimeout(tick, processed ? 20 : 500); });
  };
  tick();
  return async () => {
    stopped = true;
    clearTimeout(next);
    await current;
  };
}
