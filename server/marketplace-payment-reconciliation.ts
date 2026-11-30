import type { AuthIdentity } from './auth.js';
import type { Database } from './db.js';
import { lockMarketplaceParticipantsForReconciliation } from './marketplace-access-scope.js';
import type { MarketplacePaymentOutcome } from './marketplace-order-contract.js';
import { lockMarketplaceOrderSource, orderMissing, orderMoney, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import { applyMarketplacePaymentEffect } from './marketplace-order-transitions.js';
import { settleMarketplacePayment } from './marketplace-payments.js';

/** Internal completion of an already admitted simulation. Access loss can only cancel/compensate, never activate. */
export async function reconcileMarketplacePaymentAfterAccessLoss(db: Database, original: AuthIdentity,
  started: MarketplaceOrderRow, eventId: string, outcome: MarketplacePaymentOutcome): Promise<void> {
  if (original.org.kind !== 'matraca' || original.org.id !== started.org_id || original.user.id !== started.client_id) {
    throw orderMissing();
  }
  await db.transaction(async client => {
    await lockMarketplaceParticipantsForReconciliation(client, original, {
      orgId: started.org_id, clientId: started.client_id, mentorId: started.mentor_id,
    });
    await lockMarketplaceOrderSource(client, started.org_id, started, true);
    const current = (await client.query<MarketplaceOrderRow>(`SELECT * FROM marketplace_orders
      WHERE id=$1 AND org_id=$2 AND client_id=$3 AND mentor_id=$4 FOR UPDATE`,
    [started.id, started.org_id, started.client_id, started.mentor_id])).rows[0];
    if (!current) throw orderMissing();
    const actor = { orgId: original.org.id, userId: original.user.id };
    const settled = await settleMarketplacePayment(client, {
      orgId: current.org_id, orderId: current.id, eventId, action: 'simulate', outcome,
      actor, money: orderMoney(current), orderStatus: current.status,
    }, async () => false);
    await applyMarketplacePaymentEffect(client, current, settled.effect, actor,
      current.source_removed_at ? 'privacy_removed' : 'payment_cancelled');
  });
}
