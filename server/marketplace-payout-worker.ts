import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Database } from './db.js';
import { createMarketplaceCalendarClock, type MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import { marketplacePayoutContextJoins } from './marketplace-payouts.js';

const attemptLimit = 4;
const leaseMs = 30_000;
const holdMs = 60_000;
const defaultClock = createMarketplaceCalendarClock();

type PayoutWorkerOptions = { clock?: MarketplaceCalendarClock; payoutsEnabled?: boolean };
type Claim = { org_id: string; order_id: string; attempts: number; lease_token: string | null };
type Participants = { client_id: string; mentor_id: string };

async function claimPayout(db: Database, clock: MarketplaceCalendarClock) {
  return db.transaction(async client => {
    const now = await clock(client);
    const { rows: [claim] } = await client.query<Claim>(`WITH next AS (
      SELECT org_id,order_id,attempts FROM marketplace_payout_jobs
      WHERE state IN ('queued','held','leased') AND available_at<=$1
      ORDER BY available_at,order_id FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE marketplace_payout_jobs j
    SET state=CASE WHEN next.attempts>=$4 THEN 'failed' ELSE 'leased' END,
      attempts=LEAST(next.attempts+1,$4::integer),available_at=$2::timestamptz,
      lease_until=CASE WHEN next.attempts>=$4 THEN NULL ELSE $2::timestamptz END,
      lease_token=CASE WHEN next.attempts>=$4 THEN NULL ELSE $3::uuid END,
      failed_at=CASE WHEN next.attempts>=$4 THEN $1::timestamptz END
    FROM next WHERE (j.org_id,j.order_id)=(next.org_id,next.order_id)
    RETURNING j.org_id,j.order_id,j.attempts,j.lease_token`,
    [now, new Date(now.getTime() + leaseMs), randomUUID(), attemptLimit]);
    return claim;
  });
}

async function lockPayoutScope(client: PoolClient, claim: Claim, participants: Participants) {
  // Match the order path but do not acquire source locks: the work proof survives erasure of the source.
  await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))', [claim.org_id]);
  await client.query('SELECT id FROM orgs WHERE id=$1 FOR SHARE', [claim.org_id]);
  await client.query('SELECT id FROM users WHERE org_id=$1 AND id=ANY($2) ORDER BY id FOR SHARE',
    [claim.org_id, [participants.client_id, participants.mentor_id]]);
  await client.query('SELECT user_id FROM mentor_applications WHERE (org_id,user_id)=($1,$2) FOR SHARE',
    [claim.org_id, participants.mentor_id]);
  const pair = [participants.client_id, participants.mentor_id].sort().join(':');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,41))', [claim.org_id + ':' + pair]);
  await client.query('SELECT id FROM marketplace_orders WHERE (org_id,id)=($1,$2) FOR UPDATE', [claim.org_id, claim.order_id]);
}

async function settlePayout(db: Database, claim: Claim, clock: MarketplaceCalendarClock) {
  await db.transaction(async client => {
    const ids = [claim.org_id, claim.order_id];
    const { rows: [parties] } = await client.query<Participants>(
      'SELECT client_id,mentor_id FROM marketplace_orders WHERE (org_id,id)=($1,$2)', ids);
    if (!parties) return;
    await lockPayoutScope(client, claim, parties);
    const { rows: [payment] } = await client.query<{ status: string }>(`SELECT status FROM marketplace_payments
      WHERE (org_id,order_id)=($1,$2) FOR UPDATE`, ids);
    const { rows: [lease] } = await client.query<{ lease_until: Date }>(`SELECT lease_until FROM marketplace_payout_jobs
      WHERE (org_id,order_id)=($1,$2) AND state='leased' AND lease_token=$3 FOR UPDATE`, [...ids, claim.lease_token]);
    const now = await clock(client);
    if (!lease || lease.lease_until <= now) return;

    const { rows: [context] } = await client.query<{
      capture_id: string | null; mentor_net: number; paid: boolean; blocked: boolean; authorized: boolean;
    }>(`SELECT capture.id AS capture_id,balance.mentor_net,payout_context.blocked,payout_context.authorized,
      EXISTS (SELECT 1 FROM marketplace_payout_entries p WHERE (p.org_id,p.order_id)=(o.org_id,o.id) AND p.kind='settlement') AS paid
      FROM marketplace_orders o ${marketplacePayoutContextJoins}
      LEFT JOIN marketplace_money_entries capture ON (capture.org_id,capture.order_id)=(o.org_id,o.id) AND capture.kind='capture'
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(mentor_delta_cents),0)::int AS mentor_net FROM marketplace_money_entries m
        WHERE (m.org_id,m.order_id)=(o.org_id,o.id)
      ) balance
      WHERE (o.org_id,o.id)=($1,$2)`, [...ids, now]);
    let state: 'settled' | 'closed' | 'held' = 'closed';
    if (context?.paid) state = 'settled';
    else if (payment?.status === 'approved' && context?.capture_id && context.mentor_net > 0) {
      if (context.blocked || !context.authorized) state = 'held';
      else {
        await client.query(`INSERT INTO marketplace_payout_entries
          (org_id,order_id,kind,payout_delta_cents,currency,source_money_entry_id)
          VALUES($1,$2,'settlement',$3,'BRL',$4)`, [...ids, context.mentor_net, context.capture_id]);
        state = 'settled';
      }
    }
    const availableAt = state === 'held' ? new Date(now.getTime() + holdMs) : now;
    await client.query(`UPDATE marketplace_payout_jobs SET state=$3,available_at=$4,lease_token=NULL,lease_until=NULL,
      attempts=CASE WHEN $3='held' THEN 0 ELSE attempts END WHERE (org_id,order_id)=($1,$2)`, [...ids, state, availableAt]);
  });
}

export async function runMarketplacePayoutJob(
  db: Database, { clock = defaultClock, payoutsEnabled = true }: PayoutWorkerOptions = {},
): Promise<boolean> {
  if (!payoutsEnabled) return false;
  const claim = await claimPayout(db, clock);
  if (!claim) return false;
  if (!claim.lease_token) return true;
  try {
    await settlePayout(db, claim, clock);
  } catch {
    await db.transaction(async client => {
      const now = await clock(client);
      const retryAt = new Date(now.getTime() + (2 ** (claim.attempts - 1)) * 1000);
      await client.query(`UPDATE marketplace_payout_jobs SET state=$4,available_at=$5,lease_token=NULL,lease_until=NULL,
        failed_at=CASE WHEN $4='failed' THEN $6::timestamptz END
        WHERE (org_id,order_id)=($1,$2) AND state='leased' AND lease_token=$3`,
      [claim.org_id, claim.order_id, claim.lease_token, claim.attempts >= attemptLimit ? 'failed' : 'queued', retryAt, now]);
    });
  }
  return true;
}

export function startMarketplacePayoutWorker(db: Database, options?: PayoutWorkerOptions) {
  let stopped = false;
  let current: Promise<unknown> | undefined;
  let next: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    if (stopped) return;
    current = runMarketplacePayoutJob(db, options)
      .catch(() => {
        process.stderr.write('A fila de repasses simulados retomará o processamento no próximo ciclo.\n');
        return false;
      })
      .then(processed => { if (!stopped) next = setTimeout(tick, processed ? 20 : 1000); });
  };
  if (options?.payoutsEnabled !== false) tick();
  return async () => {
    stopped = true;
    clearTimeout(next);
    await current;
  };
}
