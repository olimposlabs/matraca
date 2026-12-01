import type { PoolClient } from 'pg';
import type { Database } from './db.js';
import { createMarketplaceCalendarClock, type MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import { mayRefundMarketplaceOrderAtSuspensionTx } from './marketplace-order-cancellation.js';
import { lockMarketplaceOrderSource, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import { marketplaceMentorSuspensionFacts, marketplacePayoutAcceptanceJoin } from './marketplace-payouts.js';
import type { MarketplaceServiceCaseReason } from './marketplace-service-case-contract.js';

type CaseFact = {
  org_id: string; order_id: string; reason: MarketplaceServiceCaseReason; source_key: string; observed_at: Date;
};

// Only facts with a persisted due date or change qualify. Passing an appointment time never establishes absence.
const eligibleFacts = `
  SELECT o.org_id,o.id AS order_id,fact.reason,fact.source_key,fact.observed_at
  FROM marketplace_orders o
  JOIN marketplace_payments payment ON (payment.org_id,payment.order_id)=(o.org_id,o.id)
  JOIN orgs tenant ON tenant.id=o.org_id
  JOIN users customer ON (customer.org_id,customer.id)=(o.org_id,o.client_id)
  JOIN users mentor ON (mentor.org_id,mentor.id)=(o.org_id,o.mentor_id)
  LEFT JOIN marketplace_human_reviews review ON (review.org_id,review.order_id)=(o.org_id,o.id)
  LEFT JOIN marketplace_development_programs program ON (program.org_id,program.order_id)=(o.org_id,o.id)
  ${marketplacePayoutAcceptanceJoin}
  CROSS JOIN LATERAL (
    ${marketplaceMentorSuspensionFacts('$1')}
    UNION ALL
    SELECT 'late_delivery','review_due:'||review.status,
      CASE WHEN review.status='in_revision' THEN review.clarification_due_at ELSE review.delivery_due_at END
    WHERE o.human_review_cancellation_pending_at IS NULL AND review.status IN('in_progress','in_revision')
      AND (CASE WHEN review.status='in_revision' THEN review.clarification_due_at ELSE review.delivery_due_at END)<=$1
    UNION ALL
    SELECT 'material_unavailable','review_material:'||grant_row.id,
      LEAST(grant_row.revoked_at, grant_row.expires_at, r.media_retired_at, r.media_removed_at)
    FROM marketplace_material_grants grant_row JOIN recordings r
      ON (r.org_id,r.id)=(grant_row.org_id,grant_row.recording_id)
    WHERE (grant_row.org_id,grant_row.order_id,grant_row.id)=(review.org_id,review.order_id,review.recording_grant_id)
      AND review.status IN('in_progress','in_revision') AND o.human_review_cancellation_pending_at IS NULL
      AND LEAST(grant_row.revoked_at,grant_row.expires_at,r.media_retired_at,r.media_removed_at)<=$1
    UNION ALL
    SELECT 'late_delivery','program_check_in_due:'||check_in.id,check_in.response_due_at
    FROM marketplace_program_check_ins check_in
    WHERE (check_in.org_id,check_in.order_id)=(program.org_id,program.order_id)
      AND check_in.replied_at IS NULL AND check_in.response_due_at<=$1 AND program.accepted_at IS NULL
    UNION ALL
    SELECT 'material_unavailable','program_material:'||check_in.id,
      LEAST(grant_row.revoked_at,grant_row.expires_at,r.media_retired_at,r.media_removed_at)
    FROM marketplace_program_check_ins check_in JOIN marketplace_material_grants grant_row
      ON (grant_row.org_id,grant_row.order_id,grant_row.id)=(check_in.org_id,check_in.order_id,check_in.grant_id)
    JOIN recordings r ON (r.org_id,r.id)=(grant_row.org_id,grant_row.recording_id)
    WHERE (check_in.org_id,check_in.order_id)=(program.org_id,program.order_id)
      AND check_in.replied_at IS NULL AND program.accepted_at IS NULL
      AND LEAST(grant_row.revoked_at,grant_row.expires_at,r.media_retired_at,r.media_removed_at)<=$1
    UNION ALL
    SELECT 'late_delivery','program_final_due',program.closes_at
    WHERE program.final_version IS NULL AND program.closes_at<=$1
  ) fact(reason,source_key,observed_at)
  WHERE ($2::uuid IS NULL OR o.id=$2) AND o.status='awaiting_inputs' AND o.contracted_at IS NOT NULL AND payment.status='approved'
    AND tenant.kind='matraca' AND tenant.status='active'
    AND tenant.privacy_erasure_started_at IS NULL AND mentor.privacy_erasure_started_at IS NULL
    AND (fact.reason='mentor_suspended' OR (
      o.source_removed_at IS NULL AND o.content_expires_at>$1 AND customer.privacy_erasure_started_at IS NULL
    ))
    AND NOT EXISTS(SELECT 1 FROM marketplace_service_case_facts prior
      WHERE (prior.org_id,prior.order_id,prior.source_key)=(o.org_id,o.id,fact.source_key))
`;

// No order is inspected until the same identity, profile and pair locks used by marketplace commands are held.
async function lockCaseReconciliationOrderTx(db: PoolClient, order: MarketplaceOrderRow) {
  await db.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))', [order.org_id]);
  await db.query('SELECT id FROM orgs WHERE id=$1 FOR SHARE', [order.org_id]);
  await db.query('SELECT id FROM users WHERE org_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE',
    [order.org_id, [order.client_id, order.mentor_id]]);
  await db.query('SELECT user_id FROM mentor_applications WHERE org_id=$1 AND user_id=$2 FOR SHARE', [order.org_id, order.mentor_id]);
  const pair = [order.client_id, order.mentor_id].sort().join(':');
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,41))', [`${order.org_id}:${pair}`]);
  await lockMarketplaceOrderSource(db, order.org_id, order, true);
  return (await db.query<MarketplaceOrderRow>('SELECT * FROM marketplace_orders WHERE org_id=$1 AND id=$2 FOR UPDATE',
    [order.org_id, order.id])).rows[0];
}

interface CaseReconciliationOptions {
  clock?: MarketplaceCalendarClock;
  limit?: number;
}

export async function reconcileMarketplaceServiceCases(db: Database, options: CaseReconciliationOptions = {}) {
  const clock = options.clock ?? createMarketplaceCalendarClock();
  const limit = Math.min(50, Math.max(1, options.limit ?? 20));
  const orders = await db.transaction(async client => (await client.query<MarketplaceOrderRow>(`
    SELECT o.* FROM marketplace_orders o
    JOIN (SELECT DISTINCT org_id,order_id FROM (${eligibleFacts}) pending ORDER BY org_id,order_id LIMIT $3) batch
      ON (batch.org_id,batch.order_id)=(o.org_id,o.id)`, [await clock(client), null, limit])).rows);
  let observed = 0;
  for (const order of orders) {
    observed += await db.transaction(async client => {
      const current = await lockCaseReconciliationOrderTx(client, order);
      if (!current) return 0;
      const facts = (await client.query<CaseFact>(`
        SELECT * FROM (${eligibleFacts}) pending ORDER BY observed_at,source_key`, [await clock(client), order.id])).rows;
      for (const fact of facts) {
        const fullRefundProtected = fact.reason === 'mentor_suspended'
          && await mayRefundMarketplaceOrderAtSuspensionTx(client, current, fact.observed_at);
        await client.query('SELECT marketplace_observe_service_case($1,$2,$3,$4,$5,$6,NULL,NULL,$7)',
          [fact.org_id, fact.order_id, fact.reason, fact.source_key, 'system', fact.observed_at, fullRefundProtected]);
      }
      return facts.length;
    });
  }
  return { scanned: orders.length, observed };
}

interface CaseWorkerOptions extends CaseReconciliationOptions {
  intervalMs?: number;
  onError?: (error: unknown) => void;
}

export function startMarketplaceServiceCaseWorker(db: Database, options: CaseWorkerOptions = {}) {
  let pending: Promise<unknown> | null = null;
  function scan() {
    if (pending) return;
    pending = reconcileMarketplaceServiceCases(db, options).catch(error => options.onError?.(error)).finally(() => { pending = null; });
  }
  const timer = setInterval(scan, options.intervalMs ?? 30_000);
  timer.unref();
  scan();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}
