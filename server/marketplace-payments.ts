import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { MarketplaceOrderError, type MarketplacePaymentOutcome, type MoneySnapshot, type OrderStatus, type PaymentStatus } from './marketplace-order-contract.js';
import { assertMarketplaceMoney } from './marketplace-payment-policy.js';

export type PaymentAction = 'simulate' | 'cancel_order';
export type PaymentDisposition = 'applied' | 'ignored_regression' | 'ignored_terminal' | 'compensated_late_approval';
export type PaymentEffect = 'none' | 'activate' | 'cancel' | 'reverse';
export interface PaymentCommand {
  orgId: string; orderId: string; eventId: string; action: PaymentAction;
  outcome?: MarketplacePaymentOutcome; money: MoneySnapshot; orderStatus: OrderStatus;
  actor: { orgId: string; userId: string } | null;
}
interface PaymentRow {
  status: PaymentStatus; revision: number; created_at: Date; updated_at: Date;
  approved_at: Date | null; refunded_at: Date | null; declined_at: Date | null; cancelled_at: Date | null;
}
interface EventRow {
  event_id: string; order_id: string; action: PaymentAction; outcome: MarketplacePaymentOutcome | null;
  intent_fingerprint: string; disposition: PaymentDisposition; result_payment_status: PaymentStatus; created_at: Date;
}
export interface PaymentView {
  status: PaymentStatus; revision: number; createdAt: string; updatedAt: string;
  approvedAt: string | null; refundedAt: string | null; declinedAt: string | null; cancelledAt: string | null;
}
export interface PaymentEventView {
  eventId: string; action: PaymentAction; outcome: MarketplacePaymentOutcome | null;
  disposition: PaymentDisposition; resultPaymentStatus: PaymentStatus; createdAt: string;
}
export interface PaymentSettlement {
  effect: PaymentEffect; replay: boolean; payment: PaymentView; event: PaymentEventView;
}
const paymentView = (row: PaymentRow): PaymentView => ({ status: row.status, revision: row.revision,
  createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  approvedAt: row.approved_at?.toISOString() ?? null, refundedAt: row.refunded_at?.toISOString() ?? null,
  declinedAt: row.declined_at?.toISOString() ?? null, cancelledAt: row.cancelled_at?.toISOString() ?? null });
const eventView = (row: EventRow): PaymentEventView => ({ eventId: row.event_id, action: row.action,
  outcome: row.outcome, disposition: row.disposition, resultPaymentStatus: row.result_payment_status, createdAt: row.created_at.toISOString() });

function intent(command: PaymentCommand) {
  return createHash('sha256').update(JSON.stringify({ orderId: command.orderId, action: command.action,
    actor: command.actor ? { orgId: command.actor.orgId, userId: command.actor.userId } : null })).digest('hex');
}

async function capture(client: PoolClient, command: PaymentCommand): Promise<string> {
  const money = command.money;
  const inserted = await client.query<{ id: string }>(`INSERT INTO marketplace_money_entries
    (org_id,order_id,event_id,kind,gross_delta_cents,commission_delta_cents,mentor_delta_cents,currency)
    VALUES($1,$2,$3,'capture',$4,$5,$6,$7) RETURNING id`,
  [command.orgId, command.orderId, command.eventId, money.grossCents, money.commissionCents, money.mentorCents, money.currency]);
  return inserted.rows[0].id;
}

async function refund(client: PoolClient, command: PaymentCommand, capturedId?: string) {
  const result = await client.query<{ id: string }>(`INSERT INTO marketplace_money_entries
    (org_id,order_id,event_id,kind,gross_delta_cents,commission_delta_cents,mentor_delta_cents,currency,reverses_entry_id)
    SELECT org_id,order_id,$3,'full_refund',-gross_delta_cents,-commission_delta_cents,-mentor_delta_cents,currency,id
    FROM marketplace_money_entries WHERE org_id=$1 AND order_id=$2 AND kind='capture'
      AND ($4::uuid IS NULL OR id=$4) RETURNING id`,
  [command.orgId, command.orderId, command.eventId, capturedId ?? null]);
  if (result.rowCount !== 1) throw new Error('Não foi encontrada a captura original para o estorno integral.');
}

/** Caller holds the order and every superior scope lock, and applies the returned effect in this same transaction. */
export async function settleMarketplacePayment(client: PoolClient, command: PaymentCommand,
  admit: () => Promise<boolean>): Promise<PaymentSettlement> {
  assertMarketplaceMoney(command.money);
  if ((command.action === 'simulate' && !['pending', 'approved', 'declined', 'cancelled'].includes(command.outcome ?? ''))
    || (command.action === 'cancel_order' && command.outcome !== undefined)) {
    throw new MarketplaceOrderError(400, 'O evento de pagamento é inválido.');
  }
  // Event IDs are tenant-wide. Serialize collisions before admission without ever locking another order.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,52))', [`${command.orgId}:${command.eventId}`]);
  const found = await client.query<PaymentRow>('SELECT * FROM marketplace_payments WHERE org_id=$1 AND order_id=$2 FOR UPDATE',
    [command.orgId, command.orderId]);
  let payment = found.rows[0];
  if (!payment) throw new MarketplaceOrderError(404, 'Pagamento não encontrado.');
  const fingerprint = intent(command);
  const previous = (await client.query<EventRow>('SELECT * FROM marketplace_payment_events WHERE org_id=$1 AND event_id=$2',
    [command.orgId, command.eventId])).rows[0];
  if (previous) {
    if (previous.order_id !== command.orderId || previous.intent_fingerprint !== fingerprint) {
      throw new MarketplaceOrderError(409, 'Esta chave já foi usada para outra operação de pagamento.');
    }
    return { effect: 'none', replay: true, payment: paymentView(payment), event: eventView(previous) };
  }

  let status = payment.status, effect: PaymentEffect = 'none', disposition: PaymentDisposition = 'applied';
  let shouldCapture = false, shouldRefund = false;
  if (command.action === 'cancel_order') {
    if (payment.status === 'pending') { status = 'cancelled'; effect = 'cancel'; }
    else if (payment.status === 'approved') { status = 'refunded'; effect = 'reverse'; shouldRefund = true; }
    else disposition = 'ignored_terminal';
  } else if (payment.status === 'pending') {
    const eligible = command.orderStatus === 'awaiting_payment' && await admit();
    if (command.outcome === 'approved') {
      shouldCapture = true;
      if (eligible) { status = 'approved'; effect = 'activate'; }
      else { status = 'refunded'; effect = 'reverse'; shouldRefund = true; disposition = 'compensated_late_approval'; }
    } else if (!eligible) { status = 'cancelled'; effect = 'cancel'; }
    else if (command.outcome === 'declined') { status = 'declined'; effect = 'cancel'; }
    else if (command.outcome === 'cancelled') { status = 'cancelled'; effect = 'cancel'; }
  } else if (payment.status === 'declined' || payment.status === 'cancelled') {
    if (command.outcome === 'approved') {
      status = 'refunded'; effect = 'reverse'; shouldCapture = true; shouldRefund = true;
      disposition = 'compensated_late_approval';
    } else disposition = 'ignored_terminal';
  } else if (payment.status === 'approved') {
    disposition = command.outcome === 'approved' ? 'ignored_terminal' : 'ignored_regression';
  } else disposition = 'ignored_terminal';

  const inserted = await client.query<EventRow>(`INSERT INTO marketplace_payment_events
    (org_id,event_id,order_id,action,intent_fingerprint,outcome,disposition,result_payment_status,actor_org_id,actor_user_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING *`,
  [command.orgId, command.eventId, command.orderId, command.action, fingerprint, command.outcome ?? null,
    disposition, status, command.actor?.orgId ?? null, command.actor?.userId ?? null]);
  if (!inserted.rowCount) throw new MarketplaceOrderError(409, 'Esta chave já foi usada para outra operação de pagamento.');
  const captureId = shouldCapture ? await capture(client, command) : undefined;
  if (shouldRefund) await refund(client, command, captureId);
  if (status !== payment.status) {
    payment = (await client.query<PaymentRow>(`UPDATE marketplace_payments SET status=$3,revision=revision+1,updated_at=clock_timestamp(),
      approved_at=CASE WHEN $3 IN ('approved','refunded') THEN COALESCE(approved_at,clock_timestamp()) ELSE approved_at END,
      refunded_at=CASE WHEN $3='refunded' THEN COALESCE(refunded_at,clock_timestamp()) ELSE refunded_at END,
      declined_at=CASE WHEN $3='declined' THEN COALESCE(declined_at,clock_timestamp()) ELSE declined_at END,
      cancelled_at=CASE WHEN $3='cancelled' THEN COALESCE(cancelled_at,clock_timestamp()) ELSE cancelled_at END
      WHERE org_id=$1 AND order_id=$2 RETURNING *`, [command.orgId, command.orderId, status])).rows[0];
  }
  return { effect, replay: false, payment: paymentView(payment), event: eventView(inserted.rows[0]) };
}
