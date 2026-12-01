import type { PoolClient } from 'pg';
import { mayRefundMarketplaceOrderAtSuspensionTx } from './marketplace-order-cancellation.js';
import type { MarketplaceOrderRow } from './marketplace-order-scope.js';
import { marketplaceMentorSuspensionFacts, marketplacePayoutAcceptanceJoin } from './marketplace-payouts.js';

type SuspensionFact = { source_key: string; observed_at: Date };

/** Read under the order lock, through the same durable acceptance cut used by the payout hold and reconciliation. */
async function pendingSuspensions(db: PoolClient, order: MarketplaceOrderRow, now: Date | string) {
  if (order.status !== 'awaiting_inputs' || !order.contracted_at) return [];
  return (await db.query<SuspensionFact>(`
    SELECT suspension.source_key,suspension.observed_at
    FROM marketplace_orders o ${marketplacePayoutAcceptanceJoin}
    CROSS JOIN LATERAL (${marketplaceMentorSuspensionFacts('$3')}) suspension
    WHERE (o.org_id,o.id)=($1,$2)
      AND NOT EXISTS(SELECT 1 FROM marketplace_service_case_facts prior
        WHERE (prior.org_id,prior.order_id,prior.source_key)=(o.org_id,o.id,suspension.source_key))
    ORDER BY suspension.observed_at,suspension.source_key`,
  [order.org_id, order.id, now])).rows;
}

/** Read-only fallback for HTTP eligibility and decisions before the background sweep has run. */
export async function hasPendingMarketplaceSuspensionRefundRightTx(db: PoolClient, order: MarketplaceOrderRow, now: Date) {
  for (const fact of await pendingSuspensions(db, order, now)) {
    if (await mayRefundMarketplaceOrderAtSuspensionTx(db, order, fact.observed_at)) return true;
  }
  return false;
}

async function observeSuspensionTx(
  db: PoolClient, order: MarketplaceOrderRow, fact: SuspensionFact, protectedRefund: boolean,
) {
  await db.query(`SELECT marketplace_observe_service_case($1,$2,'mentor_suspended',$3,'system',$4,NULL,NULL,$5)`,
    [order.org_id, order.id, fact.source_key, fact.observed_at, protectedRefund]);
}

export async function recordMarketplaceSuspensionFactTx(db: PoolClient, order: MarketplaceOrderRow, fact: SuspensionFact) {
  await observeSuspensionTx(db, order, fact, await mayRefundMarketplaceOrderAtSuspensionTx(db, order, fact.observed_at));
}

/** Preserve proven refund rights before deleting evidence or settling a case. The caller owns the order for update. */
export async function materializeMarketplaceSuspensionRefundRightsTx(
  db: PoolClient, order: MarketplaceOrderRow, now: Date | string,
) {
  for (const fact of await pendingSuspensions(db, order, now)) {
    if (await mayRefundMarketplaceOrderAtSuspensionTx(db, order, fact.observed_at)) await observeSuspensionTx(db, order, fact, true);
  }
}
