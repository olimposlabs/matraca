import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { MarketplaceOrderError, type MarketplacePaymentOutcome, type MoneySnapshot, type OrderStatus, type PaymentStatus } from './marketplace-order-contract.js';
import { assertMarketplaceMoney } from './marketplace-payment-policy.js';
import type { MarketplaceOrderRow } from './marketplace-order-scope.js';
import { compensateMarketplacePayoutTx } from './marketplace-payouts.js';

export type PaymentAction = 'simulate' | 'cancel_order';
type PaymentEventAction = PaymentAction | 'case_refund';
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
  event_id: string; order_id: string; action: PaymentEventAction; outcome: MarketplacePaymentOutcome | null;
  intent_fingerprint: string; disposition: PaymentDisposition; result_payment_status: PaymentStatus; created_at: Date;
  refund_remaining_gross_cents: number | null;
}
export interface PaymentView {
  status: PaymentStatus; revision: number; createdAt: string; updatedAt: string;
  approvedAt: string | null; refundedAt: string | null; declinedAt: string | null; cancelledAt: string | null;
}
export interface PaymentEventView {
  eventId: string; action: PaymentEventAction; outcome: MarketplacePaymentOutcome | null;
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

async function capture(client: PoolClient, command: PaymentCommand) {
  const money = command.money;
  await client.query(`INSERT INTO marketplace_money_entries
    (org_id,order_id,event_id,kind,gross_delta_cents,commission_delta_cents,mentor_delta_cents,currency)
    VALUES($1,$2,$3,'capture',$4,$5,$6,$7)`,
  [command.orgId, command.orderId, command.eventId, money.grossCents, money.commissionCents, money.mentorCents, money.currency]);
}

type OrderKey = Pick<MarketplaceOrderRow, 'org_id' | 'id'>;
type RefundBasis = {
  capture_id: string; captured_gross: number; captured_commission: number; captured_mentor: number; currency: 'BRL';
  refunded_gross: number; refunded_commission: number; refunded_mentor: number;
};

async function refundBasis(client: PoolClient, order: OrderKey) {
  return (await client.query<RefundBasis>(`SELECT
    capture.id AS capture_id,capture.gross_delta_cents AS captured_gross,
    capture.commission_delta_cents AS captured_commission,capture.mentor_delta_cents AS captured_mentor,capture.currency,refund.*
    FROM marketplace_money_entries capture
    CROSS JOIN LATERAL (
      SELECT COALESCE(-SUM(gross_delta_cents),0)::int AS refunded_gross,
        COALESCE(-SUM(commission_delta_cents),0)::int AS refunded_commission,
        COALESCE(-SUM(mentor_delta_cents),0)::int AS refunded_mentor
      FROM marketplace_money_entries
      WHERE (org_id,order_id)=(capture.org_id,capture.order_id) AND kind IN ('partial_refund','full_refund')
    ) refund
    WHERE (capture.org_id,capture.order_id)=($1,$2) AND capture.kind='capture'`, [order.org_id, order.id])).rows[0];
}

export async function readMarketplaceRefundBalanceTx(client: PoolClient, order: OrderKey) {
  const basis = await refundBasis(client, order);
  return {
    remainingGrossCents: basis ? basis.captured_gross - basis.refunded_gross : 0,
    remainingMentorCents: basis ? basis.captured_mentor - basis.refunded_mentor : 0,
  };
}

interface RefundReceipt {
  entryId: string; grossCents: number; commissionCents: number; mentorCents: number;
  currency: 'BRL'; remainingGrossCents: number;
}

async function appendRefund(
  client: PoolClient, order: OrderKey, eventId: string, basis: RefundBasis, grossCents: number,
): Promise<RefundReceipt> {
  const cumulativeGross = basis.refunded_gross + grossCents;
  const remainingGrossCents = basis.captured_gross - cumulativeGross;
  // Half-up allocation on the cumulative refunded amount distributes rounding exactly once.
  const denominator = BigInt(basis.captured_gross);
  const numerator = BigInt(basis.captured_commission) * BigInt(cumulativeGross);
  const cumulativeCommission = Number((2n * numerator + denominator) / (2n * denominator));
  const commissionCents = cumulativeCommission - basis.refunded_commission;
  const mentorCents = grossCents - commissionCents;
  const { rows: [{ id: entryId }] } = await client.query<{ id: string }>(`INSERT INTO marketplace_money_entries
    (org_id,order_id,event_id,kind,gross_delta_cents,commission_delta_cents,mentor_delta_cents,currency,reverses_entry_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [
    order.org_id, order.id, eventId, remainingGrossCents === 0 ? 'full_refund' : 'partial_refund',
    -grossCents, -commissionCents, -mentorCents, basis.currency, basis.capture_id,
  ]);
  await compensateMarketplacePayoutTx(client, order, entryId);
  return { entryId, grossCents, commissionCents, mentorCents, currency: basis.currency, remainingGrossCents };
}

async function lockPayment(client: PoolClient, order: OrderKey, eventId: string) {
  // Event IDs are tenant-wide. Serialize collisions before admission without ever locking another order.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,52))', [order.org_id + ':' + eventId]);
  const { rows: [payment] } = await client.query<PaymentRow>(
    'SELECT * FROM marketplace_payments WHERE org_id=$1 AND order_id=$2 FOR UPDATE', [order.org_id, order.id]);
  if (!payment) throw new MarketplaceOrderError(404, 'Pagamento não encontrado.');
  return payment;
}

async function previousEvent(client: PoolClient, order: OrderKey, eventId: string, fingerprint: string) {
  const { rows: [previous] } = await client.query<EventRow>(
    'SELECT * FROM marketplace_payment_events WHERE org_id=$1 AND event_id=$2', [order.org_id, eventId]);
  if (previous && (previous.order_id !== order.id || previous.intent_fingerprint !== fingerprint)) {
    throw new MarketplaceOrderError(409, 'Esta chave já foi usada para outra operação de pagamento.');
  }
  return previous;
}

async function setPaymentStatus(client: PoolClient, order: OrderKey, status: PaymentStatus) {
  return (await client.query<PaymentRow>(`UPDATE marketplace_payments SET status=$3,revision=revision+1,updated_at=clock_timestamp(),
    approved_at=CASE WHEN $3 IN ('approved','refunded') THEN COALESCE(approved_at,clock_timestamp()) ELSE approved_at END,
    refunded_at=CASE WHEN $3='refunded' THEN COALESCE(refunded_at,clock_timestamp()) ELSE refunded_at END,
    declined_at=CASE WHEN $3='declined' THEN COALESCE(declined_at,clock_timestamp()) ELSE declined_at END,
    cancelled_at=CASE WHEN $3='cancelled' THEN COALESCE(cancelled_at,clock_timestamp()) ELSE cancelled_at END
    WHERE org_id=$1 AND order_id=$2 RETURNING *`, [order.org_id, order.id, status])).rows[0];
}

/** Caller owns the locked order and scoped case, and will persist the decision in the same transaction. */
export async function settleMarketplaceCaseRefundTx(client: PoolClient, order: OrderKey, command: {
  caseId: string; decisionId: string; actor: { orgId: string; userId: string }; grossCents: number | 'remaining';
}): Promise<{ replay: boolean; payment: PaymentView; refund: RefundReceipt }> {
  if (command.grossCents !== 'remaining' && (!Number.isSafeInteger(command.grossCents) || command.grossCents <= 0)) {
    throw new MarketplaceOrderError(400, 'O estorno exige um valor positivo em centavos.');
  }
  let payment = await lockPayment(client, order, command.decisionId);
  const fingerprint = createHash('sha256').update(JSON.stringify({
    orderId: order.id, action: 'case_refund', caseId: command.caseId, grossCents: command.grossCents,
    actor: { orgId: command.actor.orgId, userId: command.actor.userId },
  })).digest('hex');
  const previous = await previousEvent(client, order, command.decisionId, fingerprint);
  if (previous) {
    const { rows: [receipt] } = await client.query<Omit<RefundReceipt, 'remainingGrossCents'>>(`SELECT id AS "entryId",
      -gross_delta_cents AS "grossCents",-commission_delta_cents AS "commissionCents",-mentor_delta_cents AS "mentorCents",currency
      FROM marketplace_money_entries WHERE (org_id,order_id,event_id)=($1,$2,$3) AND kind IN ('partial_refund','full_refund')`,
    [order.org_id, order.id, command.decisionId]);
    if (!receipt || previous.refund_remaining_gross_cents === null) throw new Error('Decisão de estorno sem recibo.');
    return { replay: true, payment: paymentView(payment), refund: { ...receipt, remainingGrossCents: previous.refund_remaining_gross_cents } };
  }
  const basis = await refundBasis(client, order);
  if (!basis || payment.status !== 'approved') {
    throw new MarketplaceOrderError(409, 'Não há pagamento aprovado para estornar.');
  }
  const residual = basis.captured_gross - basis.refunded_gross;
  const grossCents = command.grossCents === 'remaining' ? residual : command.grossCents;
  if (grossCents <= 0 || grossCents > residual) throw new MarketplaceOrderError(409, 'O estorno supera o saldo disponível.');
  const remains = residual - grossCents;
  const status = remains === 0 ? 'refunded' : 'approved';
  await client.query(`INSERT INTO marketplace_payment_events
    (org_id,event_id,order_id,action,intent_fingerprint,disposition,result_payment_status,actor_org_id,actor_user_id,
      case_id,refund_remaining_gross_cents)
    VALUES($1,$2,$3,'case_refund',$4,'applied',$5,$6,$7,$8,$9)`,
  [order.org_id, command.decisionId, order.id, fingerprint, status, command.actor.orgId, command.actor.userId, command.caseId, remains]);
  const refund = await appendRefund(client, order, command.decisionId, basis, grossCents);
  if (status === 'refunded') payment = await setPaymentStatus(client, order, status);
  return { replay: false, payment: paymentView(payment), refund };
}

/** Caller holds the order and every superior scope lock, and applies the returned effect in this same transaction. */
export async function settleMarketplacePayment(client: PoolClient, command: PaymentCommand,
  admit: () => Promise<boolean>): Promise<PaymentSettlement> {
  assertMarketplaceMoney(command.money);
  if ((command.action === 'simulate' && !['pending', 'approved', 'declined', 'cancelled'].includes(command.outcome ?? ''))
    || (command.action === 'cancel_order' && command.outcome !== undefined)) {
    throw new MarketplaceOrderError(400, 'O evento de pagamento é inválido.');
  }
  const order = { org_id: command.orgId, id: command.orderId };
  let payment = await lockPayment(client, order, command.eventId);
  const fingerprint = intent(command);
  const previous = await previousEvent(client, order, command.eventId, fingerprint);
  if (previous) {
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
  if (shouldCapture) await capture(client, command);
  if (shouldRefund) {
    const basis = await refundBasis(client, order);
    if (!basis) throw new Error('Não foi encontrada a captura original para o estorno integral.');
    await appendRefund(client, order, command.eventId, basis, basis.captured_gross - basis.refunded_gross);
  }
  if (status !== payment.status) payment = await setPaymentStatus(client, order, status);
  return { effect, replay: false, payment: paymentView(payment), event: eventView(inserted.rows[0]) };
}
