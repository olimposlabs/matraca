import type { PoolClient } from 'pg';
import type { OrderCancellationReason } from './marketplace-order-contract.js';
import { cancelMarketplaceMaterialReaders } from './marketplace-material-retention.js';
import { orderConflict, orderMoney, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import { settleMarketplacePayment, type PaymentEffect } from './marketplace-payments.js';
import { releaseRequestSelection } from './marketplace-selection-state.js';

type OrderActor = { orgId: string; userId: string } | null;
type OrderEventIntent = { clientKey: string; fingerprint: string };

/** The caller holds the order, its source and all applicable participant locks. */
export async function applyMarketplacePaymentEffect(
  client: PoolClient,
  row: MarketplaceOrderRow,
  effect: PaymentEffect,
  actor: OrderActor,
  reason: OrderCancellationReason | null,
  intent?: OrderEventIntent,
) {
  if (effect === 'none' || row.status === 'cancelled') return;
  const activated = effect === 'activate';
  const status = activated ? 'awaiting_inputs' : 'cancelled';
  if (!activated && !reason) throw new Error('Cancelamento exige motivo.');
  const next = await client.query<{ revision: number }>(`
    UPDATE marketplace_orders SET status=$4,revision=revision+1,updated_at=clock_timestamp(),
      contracted_at=CASE WHEN $4='awaiting_inputs' THEN clock_timestamp() ELSE contracted_at END,
      cancelled_at=CASE WHEN $4='cancelled' THEN clock_timestamp() ELSE NULL END,cancellation_reason=$5
    WHERE org_id=$1 AND id=$2 AND revision=$3 RETURNING revision
  `, [row.org_id, row.id, row.revision, status, reason]);
  if (!next.rowCount) throw orderConflict();
  await client.query(`INSERT INTO marketplace_order_events
    (org_id,order_id,order_revision,kind,previous_status,status,actor_org_id,actor_user_id,client_key,fingerprint,reason_code)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [
    row.org_id, row.id, next.rows[0].revision, activated ? 'activated' : 'cancelled', row.status, status,
    actor?.orgId ?? null, actor?.userId ?? null, intent?.clientKey ?? null, intent?.fingerprint ?? null, reason,
  ]);
  if (!activated && row.status === 'awaiting_payment' && row.request_id && row.selection_id) {
    await releaseRequestSelection(client, row.org_id, row.request_id, row.selection_id, intent ? 'manual' : 'ineligible');
  }
  if (!activated) await cancelMarketplaceMaterialReaders(client, [], [row.id]);
}

export async function cancelMarketplaceOrderTx(
  client: PoolClient,
  row: MarketplaceOrderRow,
  eventId: string,
  actor: OrderActor,
  reason: OrderCancellationReason,
  intent?: OrderEventIntent,
) {
  const settled = await settleMarketplacePayment(client, {
    orgId: row.org_id, orderId: row.id, eventId, action: 'cancel_order', money: orderMoney(row),
    orderStatus: row.status, actor,
  }, async () => false);
  await applyMarketplacePaymentEffect(client, row, settled.effect, actor, reason, intent);
  return settled;
}
