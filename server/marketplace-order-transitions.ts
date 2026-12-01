import type { PoolClient } from 'pg';
import type { OrderCancellationReason } from './marketplace-order-contract.js';
import { cancelMarketplaceMaterialReaders } from './marketplace-material-retention.js';
import { orderConflict, orderMoney, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import { settleMarketplacePayment, type PaymentEffect } from './marketplace-payments.js';
import { releaseRequestSelection } from './marketplace-selection-state.js';
import { releaseFutureMarketplaceBookingsTx, releaseMarketplaceBookingsTx } from './marketplace-bookings.js';
import { invalidateMarketplacePrivateLessonRemindersTx } from './marketplace-private-lessons.js';

type OrderActor = { orgId: string; userId: string } | null;
type OrderEventIntent = { clientKey: string; fingerprint: string };
type ReviewCancellationReason = 'client_requested' | 'operator_requested' | 'material_unavailable' | 'privacy_removed';

/** The caller holds the order, its source and all applicable participant locks. */
export async function applyMarketplacePaymentEffect(
  client: PoolClient,
  row: MarketplaceOrderRow,
  effect: PaymentEffect,
  actor: OrderActor,
  reason: OrderCancellationReason | null,
  intent?: OrderEventIntent,
  options?: { futureBookingsAfter: Date },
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
  if (!activated) {
    if (row.service_type !== 'human_review') {
      const bookingReason = reason === 'privacy_removed' ? 'privacy_removed' : 'order_cancelled';
      if (options) await releaseFutureMarketplaceBookingsTx(client, row.org_id, row.id, bookingReason, options.futureBookingsAfter);
      else await releaseMarketplaceBookingsTx(client, row.org_id, row.id, bookingReason);
    }
    if (row.service_type === 'private_lesson') await invalidateMarketplacePrivateLessonRemindersTx(client, row);
    await cancelMarketplaceMaterialReaders(client, [], [row.id]);
  }
}

export async function cancelMarketplaceOrderTx(
  client: PoolClient,
  row: MarketplaceOrderRow,
  eventId: string,
  actor: OrderActor,
  reason: OrderCancellationReason,
  intent?: OrderEventIntent,
) {
  if (row.human_review_work_started_at && reason !== 'mentor_cancelled') throw orderConflict();
  const settled = await settleMarketplacePayment(client, {
    orgId: row.org_id, orderId: row.id, eventId, action: 'cancel_order', money: orderMoney(row),
    orderStatus: row.status, actor,
  }, async () => false);
  await applyMarketplacePaymentEffect(client, row, settled.effect, actor, reason, intent);
  return settled;
}

/** Record an operational handoff after work started, while keeping payment and the ledger intact. */
export async function requestMarketplaceReviewCancellation(
  client: PoolClient, row: MarketplaceOrderRow, actor: OrderActor, reason: ReviewCancellationReason,
  intent?: OrderEventIntent,
) {
  if (!row.human_review_work_started_at || row.status !== 'awaiting_inputs') throw orderConflict();
  if (row.human_review_cancellation_pending_at) return;
  const updated = await client.query(`UPDATE marketplace_orders
    SET human_review_cancellation_pending_at=clock_timestamp(),human_review_cancellation_reason=$4,
      revision=revision+1,updated_at=clock_timestamp()
    WHERE org_id=$1 AND id=$2 AND revision=$3 RETURNING revision`, [row.org_id, row.id, row.revision, reason]);
  if (!updated.rowCount) throw orderConflict();
  await client.query(`INSERT INTO marketplace_order_events
    (org_id,order_id,order_revision,kind,previous_status,status,actor_org_id,actor_user_id,client_key,fingerprint,reason_code)
    VALUES($1,$2,$3,'cancellation_requested',$4,$4,$5,$6,$7,$8,$9)`, [row.org_id, row.id, updated.rows[0].revision, row.status,
    actor?.orgId ?? null, actor?.userId ?? null, intent?.clientKey ?? null, intent?.fingerprint ?? null, reason]);
  await cancelMarketplaceMaterialReaders(client, [], [row.id]);
}
