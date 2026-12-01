import type { PoolClient } from 'pg';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { MarketplaceInteractionError } from './marketplace-action-limits.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import { interactionFingerprint } from './marketplace-conversations.js';
import { readMarketplaceOrderCancellationPolicyTx, type MarketplaceOrderBookingRequirements } from './marketplace-order-cancellation.js';
import type { MarketplaceOrderRow } from './marketplace-order-scope.js';
import { applyMarketplacePaymentEffect } from './marketplace-order-transitions.js';
import { readMarketplaceRefundBalanceTx, settleMarketplaceCaseRefundTx } from './marketplace-payments.js';
import { authorizeMarketplacePayoutByDecisionTx } from './marketplace-payouts.js';
import type {
  MarketplaceManualCaseReason, MarketplaceOpenServiceCase, MarketplaceServiceCaseDecisionInput, MarketplaceServiceCaseDecisionReason,
  MarketplaceServiceCaseDetail, MarketplaceServiceCaseFact, MarketplaceServiceCaseReason, MarketplaceServiceCaseResponse,
  MarketplaceServiceCaseStatus, MarketplaceServiceCaseSummary, MarketplaceServiceCasesPage,
} from './marketplace-service-case-contract.js';
import { readServiceCaseDeliveryTx, readServiceCaseEvidenceTx, readServiceCaseMeetingsTx } from './marketplace-service-case-evidence.js';
import { hasPendingMarketplaceSuspensionRefundRightTx, materializeMarketplaceSuspensionRefundRightsTx } from './marketplace-service-case-suspensions.js';

export interface MarketplaceServiceCaseRuntime { clock: MarketplaceCalendarClock; bookingRequirements?: MarketplaceOrderBookingRequirements }
type Action = 'open' | 'respond' | 'decide';
type CaseRow = { id: string; status: MarketplaceServiceCaseStatus; reason: MarketplaceServiceCaseReason;
  order_id: string; revision: number; opened_at: Date; resolved_at: Date | null; full_refund_protected: boolean };
const header = 'id,order_id,status,reason,revision,opened_at,resolved_at,full_refund_protected';
const missing = () => new MarketplaceInteractionError(404, 'Caso de serviço não encontrado.');
const denied = () => new MarketplaceInteractionError(403, 'Esta ação não está disponível neste caso.');
const conflict = () => new MarketplaceInteractionError(409, 'O caso mudou. Recarregue antes de continuar.');

export function marketplaceServiceCaseSummary(
  row: Omit<CaseRow, 'full_refund_protected'>, serviceType: MarketplaceOrderRow['service_type'],
): MarketplaceServiceCaseSummary {
  return { id: row.id, orderId: row.order_id, serviceType, status: row.status, reason: row.reason, revision: row.revision,
    openedAt: row.opened_at.toISOString(), decidedAt: row.resolved_at?.toISOString() ?? null };
}

function requireCaseActor(scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow) {
  if (!order.contracted_at || (scope.actorSide === 'client' && !scope.clientActive)
    || (scope.actorSide === 'mentor' && !scope.mentorActive)) throw missing();
}

function contentAvailable(scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, now: Date) {
  return scope.partiesAvailable && !order.source_removed_at && order.content_expires_at > now;
}

export async function hasOpenMarketplaceServiceCaseTx(db: PoolClient, orgId: string, orderId: string): Promise<boolean> {
  return !!(await db.query(`SELECT 1 FROM marketplace_service_cases WHERE org_id=$1 AND order_id=$2 AND status='open'`, [orgId, orderId])).rowCount;
}

async function caseRow(db: PoolClient, order: MarketplaceOrderRow, caseId: string): Promise<CaseRow> {
  const row = (await db.query<CaseRow>(`SELECT ${header} FROM marketplace_service_cases WHERE org_id=$1 AND order_id=$2 AND id=$3`,
    [order.org_id, order.id, caseId])).rows[0];
  if (!row) throw missing();
  return row;
}

async function openOptions(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, now: Date, runtime: MarketplaceServiceCaseRuntime,
): Promise<Pick<MarketplaceServiceCasesPage, 'canOpen' | 'allowedReasons' | 'eligibleMeetings'>> {
  if (scope.actorSide === 'operator' || scope.actorSide === 'mentor' && !scope.mentorApproved
    || !contentAvailable(scope, order, now) || await hasOpenMarketplaceServiceCaseTx(db, order.org_id, order.id)) {
    return { canOpen: false, allowedReasons: [], eligibleMeetings: [] };
  }
  if ((await readMarketplaceRefundBalanceTx(db, order)).remainingGrossCents < 1) {
    return { canOpen: false, allowedReasons: [], eligibleMeetings: [] };
  }
  const delivery = await readServiceCaseDeliveryTx(db, order);
  const eligibleMeetings = order.status === 'awaiting_inputs' ? await readServiceCaseMeetingsTx(db, order, now) : [];
  const allowedReasons: MarketplaceManualCaseReason[] = [];
  const cancel = await readMarketplaceOrderCancellationPolicyTx(db, order, scope.actorSide, now, runtime.bookingRequirements);
  if (cancel === 'operational' && !delivery?.acceptedAt && !await hasPendingMarketplaceSuspensionRefundRightTx(db, order, now)) {
    allowedReasons.push('cancellation_requested');
  }
  if (delivery?.deliveredAt) allowedReasons.push('quality_disputed');
  if (eligibleMeetings.length) allowedReasons.push('absence_reported');
  return { canOpen: !!allowedReasons.length, allowedReasons, eligibleMeetings };
}

export async function listMarketplaceServiceCasesTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, runtime: MarketplaceServiceCaseRuntime,
): Promise<MarketplaceServiceCasesPage> {
  // Checkout does not yet have a paid case. Its page can render the safe empty state.
  if (!order.contracted_at) return { orderId: order.id, orderRevision: order.revision, canOpen: false,
    allowedReasons: [], eligibleMeetings: [], cases: [] };
  requireCaseActor(scope, order);
  const now = await runtime.clock(db);
  const rows = (await db.query<CaseRow>(`SELECT ${header} FROM marketplace_service_cases WHERE org_id=$1 AND order_id=$2
    ORDER BY (status='open') DESC,opened_at DESC,id LIMIT 50`, [order.org_id, order.id])).rows;
  return { orderId: order.id, orderRevision: order.revision, ...await openOptions(db, scope, order, now, runtime),
    cases: rows.map(row => marketplaceServiceCaseSummary(row, order.service_type)) };
}

async function readDecisionTx(db: PoolClient, order: MarketplaceOrderRow, caseId: string): Promise<MarketplaceServiceCaseDetail['decision']> {
  const row = (await db.query<{
    id: string; action: MarketplaceServiceCaseDecisionInput['action']; release_payout: boolean; balance_before_cents: number;
    reason_code: MarketplaceServiceCaseDecisionReason; actor_side: 'operator' | 'client';
    gross_cents: number | null; commission_cents: number | null; mentor_cents: number | null;
  }>(`
    SELECT d.id,d.action,d.release_payout,d.balance_before_cents,d.reason_code,d.actor_side,
      -money.gross_delta_cents AS gross_cents,-money.commission_delta_cents AS commission_cents,-money.mentor_delta_cents AS mentor_cents
    FROM marketplace_service_case_decisions d
    LEFT JOIN marketplace_money_entries money ON (money.org_id,money.order_id,money.event_id)=(d.org_id,d.order_id,d.id)
      AND money.kind IN('full_refund','partial_refund')
    WHERE d.org_id=$1 AND d.order_id=$2 AND d.case_id=$3`, [order.org_id, order.id, caseId])).rows[0];
  if (!row) return null;
  const refund = row.gross_cents === null ? null : {
    grossCents: row.gross_cents, commissionCents: row.commission_cents!, mentorCents: row.mentor_cents!,
    remainingGrossCents: row.balance_before_cents - row.gross_cents, currency: 'BRL' as const,
  };
  return { id: row.id, action: row.action, reasonCode: row.reason_code, actorSide: row.actor_side, releasePayout: row.release_payout, refund };
}

async function refundProtected(
  db: PoolClient, order: MarketplaceOrderRow, row: CaseRow, now: Date, runtime: MarketplaceServiceCaseRuntime,
) {
  return row.full_refund_protected
    || await readMarketplaceOrderCancellationPolicyTx(db, order, 'client', now, runtime.bookingRequirements) === 'full_refund'
    || await hasPendingMarketplaceSuspensionRefundRightTx(db, order, now);
}

export async function readMarketplaceServiceCaseTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, caseId: string, runtime: MarketplaceServiceCaseRuntime,
): Promise<MarketplaceServiceCaseDetail> {
  requireCaseActor(scope, order);
  const row = await caseRow(db, order, caseId);
  const now = await runtime.clock(db), available = contentAvailable(scope, order, now);
  const operator = scope.actorSide === 'operator';
  const seeEvidence = available && (operator || scope.actorSide === 'client' || scope.mentorApproved && !scope.blocked);
  const balance = await readMarketplaceRefundBalanceTx(db, order);
  const narratives = available ? (await db.query<MarketplaceServiceCaseDetail['narratives'][number]>(`
    SELECT id,kind,side,text,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
    FROM marketplace_service_case_narratives WHERE org_id=$1 AND order_id=$2 AND case_id=$3
      AND ($4='operator' OR side=$4 OR kind='decision') ORDER BY created_at,id`,
  [order.org_id, order.id, row.id, scope.actorSide])).rows : [];
  const facts = seeEvidence ? (await db.query<{
    reason: MarketplaceServiceCaseFact['reason']; side: MarketplaceServiceCaseFact['side']; observed_at: Date; meeting_number: number | null;
  }>(`SELECT reason,side,observed_at,meeting_number FROM marketplace_service_case_facts WHERE org_id=$1 AND order_id=$2 AND case_id=$3
    ORDER BY observed_at,id`, [order.org_id, order.id, row.id])).rows.map(fact => ({
    reason: fact.reason, side: fact.side, observedAt: fact.observed_at.toISOString(), meetingNumber: fact.meeting_number,
  })) : [];
  const evidence = seeEvidence ? await readServiceCaseEvidenceTx(db, order, row.id) : null;
  if (available && operator) {
    await db.query(`INSERT INTO marketplace_service_case_access_events(org_id,order_id,case_id,actor_org_id,actor_user_id,bucket)
      VALUES($1,$2,$3,$4,$5,date_bin(interval '10 minutes',clock_timestamp(),timestamptz '2000-01-01')) ON CONFLICT DO NOTHING`,
    [order.org_id, order.id, row.id, scope.actor.org.id, scope.actor.user.id]);
  }
  const canDecide = operator && row.status === 'open';
  const requiresFullRefund = row.status === 'open' && balance.remainingGrossCents > 0
    && await refundProtected(db, order, row, now, runtime);
  return { case: marketplaceServiceCaseSummary(row, order.service_type), canRespond: !operator && available && row.status === 'open',
    canDecide, canWriteNarrative: available && row.status === 'open', requiresFullRefund,
    remainingGrossCents: balance.remainingGrossCents, canReleasePayout: canDecide && !requiresFullRefund && balance.remainingMentorCents > 0,
    narratives, facts, decision: await readDecisionTx(db, order, row.id), evidence };
}

async function priorCommand(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
  clientKey: string, fingerprint: string,
) {
  const prior = (await db.query<{ case_id: string; fingerprint: string }>(`
    SELECT case_id,fingerprint FROM marketplace_service_case_commands
    WHERE org_id=$1 AND order_id=$2 AND actor_org_id=$3 AND actor_user_id=$4 AND client_key=$5`,
  [order.org_id, order.id, scope.actor.org.id, scope.actor.user.id, clientKey])).rows[0];
  if (prior && prior.fingerprint !== fingerprint) throw conflict();
  return prior?.case_id ?? null;
}

async function recordCommand(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, caseId: string,
  clientKey: string, action: Action, fingerprint: string,
) {
  await db.query(`INSERT INTO marketplace_service_case_commands(org_id,order_id,case_id,actor_org_id,actor_user_id,client_key,action,fingerprint)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [order.org_id, order.id, caseId, scope.actor.org.id, scope.actor.user.id, clientKey, action, fingerprint]);
}

async function narrative(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, caseId: string,
  kind: MarketplaceServiceCaseDetail['narratives'][number]['kind'], text: string, now: Date,
) {
  await db.query(`INSERT INTO marketplace_service_case_narratives(org_id,order_id,case_id,kind,side,text,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7)`, [order.org_id, order.id, caseId, kind, scope.actorSide, text, now]);
}

export async function openMarketplaceServiceCaseTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
  input: MarketplaceOpenServiceCase, runtime: MarketplaceServiceCaseRuntime,
) {
  requireCaseActor(scope, order);
  if (scope.actorSide === 'operator') throw denied();
  const fingerprint = interactionFingerprint({ action: 'open', ...input, clientKey: undefined });
  const prior = await priorCommand(db, scope, order, input.clientKey, fingerprint);
  if (prior) return { ...await readMarketplaceServiceCaseTx(db, scope, order, prior, runtime), replay: true };
  const now = await runtime.clock(db);
  if (!contentAvailable(scope, order, now) || scope.actorSide === 'mentor' && !scope.mentorApproved) throw denied();
  if (order.revision !== input.expectedOrderRevision) throw conflict();
  const options = await openOptions(db, scope, order, now, runtime);
  if (!options.allowedReasons.includes(input.reason)) throw conflict();
  const selected = options.eligibleMeetings.find(item => item.meetingNumber === input.meetingNumber && item.bookingId === input.expectedBookingId);
  if (input.reason === 'absence_reported' && !selected) throw conflict();
  const caseId = (await db.query<{ id: string | null }>(`SELECT marketplace_observe_service_case($1,$2,$3,$4,$5,$6,$7,$8) AS id`,
  [order.org_id, order.id, input.reason, `manual:${scope.actor.user.id}:${input.clientKey}`, scope.actorSide, now,
    selected?.meetingNumber ?? null, selected?.bookingId ?? null])).rows[0].id;
  if (!caseId) throw conflict();
  await narrative(db, scope, order, caseId, 'opening', input.narrative, now);
  await recordCommand(db, scope, order, caseId, input.clientKey, 'open', fingerprint);
  return { ...await readMarketplaceServiceCaseTx(db, scope, order, caseId, runtime), replay: false };
}

export async function respondMarketplaceServiceCaseTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, caseId: string,
  input: MarketplaceServiceCaseResponse, runtime: MarketplaceServiceCaseRuntime,
) {
  requireCaseActor(scope, order);
  if (scope.actorSide === 'operator') throw denied();
  const fingerprint = interactionFingerprint({ action: 'respond', caseId, ...input, clientKey: undefined });
  const prior = await priorCommand(db, scope, order, input.clientKey, fingerprint);
  if (prior) return { ...await readMarketplaceServiceCaseTx(db, scope, order, prior, runtime), replay: true };
  const now = await runtime.clock(db), row = await caseRow(db, order, caseId);
  if (!contentAvailable(scope, order, now)) throw denied();
  if (row.status !== 'open' || row.revision !== input.expectedRevision) throw conflict();
  await narrative(db, scope, order, caseId, 'response', input.narrative, now);
  await db.query(`UPDATE marketplace_service_cases SET revision=revision+1 WHERE org_id=$1 AND order_id=$2 AND id=$3`,
    [order.org_id, order.id, caseId]);
  await recordCommand(db, scope, order, caseId, input.clientKey, 'respond', fingerprint);
  return { ...await readMarketplaceServiceCaseTx(db, scope, order, caseId, runtime), replay: false };
}

type CaseSettlement = Pick<MarketplaceServiceCaseDecisionInput, 'reasonCode' | 'reason' | 'releasePayout'> & (
  { action: 'close_without_refund' } | { action: 'refund'; grossCents: number | 'remaining' }
);

async function settleCase(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, row: CaseRow,
  input: CaseSettlement, now: Date, runtime: MarketplaceServiceCaseRuntime, cancellationIntent?: { clientKey: string; fingerprint: string },
) {
  const caseId = row.id;
  const amount = input.action === 'refund' ? input.grossCents : null;
  const balance = await readMarketplaceRefundBalanceTx(db, order);
  const refund = amount === 'remaining' ? balance.remainingGrossCents : amount;
  if (refund !== null && (refund < 1 || refund > balance.remainingGrossCents)) throw conflict();
  if (balance.remainingGrossCents > 0 && await refundProtected(db, order, row, now, runtime)
    && refund !== balance.remainingGrossCents) {
    throw new MarketplaceInteractionError(409, 'As condições contratadas garantem o estorno do saldo integral.');
  }
  if (input.releasePayout && (balance.remainingMentorCents === 0 || refund === balance.remainingGrossCents)) throw conflict();
  if (scope.actorSide === 'operator') await materializeMarketplaceSuspensionRefundRightsTx(db, order, now);
  const actor = { orgId: scope.actor.org.id, userId: scope.actor.user.id };
  const decisionId = (await db.query<{ id: string }>(`
    INSERT INTO marketplace_service_case_decisions(org_id,order_id,case_id,action,release_payout,policy_version,reason_code,actor_side,
      requested_gross_cents,refund_remaining,balance_before_cents,actor_org_id,actor_user_id,decided_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
  [order.org_id, order.id, caseId, input.action, input.releasePayout, order.policy_version, input.reasonCode, scope.actorSide,
    typeof amount === 'number' ? amount : null,
    amount === 'remaining', balance.remainingGrossCents, actor.orgId, actor.userId, now])).rows[0].id;
  if (amount !== null) await settleMarketplaceCaseRefundTx(db, order, { caseId, decisionId, actor, grossCents: amount });
  await applyMarketplacePaymentEffect(db, order, 'cancel', actor,
    scope.actorSide === 'client' ? 'client_cancelled' : 'operator_cancelled', cancellationIntent, { futureBookingsAfter: now });
  await db.query(`UPDATE marketplace_service_cases SET status='resolved',resolved_at=$4,revision=revision+1
    WHERE org_id=$1 AND order_id=$2 AND id=$3`, [order.org_id, order.id, caseId, now]);
  if (input.releasePayout) {
    if ((await readMarketplaceRefundBalanceTx(db, order)).remainingMentorCents <= 0) throw conflict();
    await authorizeMarketplacePayoutByDecisionTx(db, order, { caseId, decisionId });
  }
  if (input.reason) {
    if (!contentAvailable(scope, order, await runtime.clock(db))) throw conflict();
    await narrative(db, scope, order, caseId, 'decision', input.reason, now);
  }
}

export async function decideMarketplaceServiceCaseTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, caseId: string,
  input: MarketplaceServiceCaseDecisionInput, runtime: MarketplaceServiceCaseRuntime,
) {
  requireCaseActor(scope, order);
  if (scope.actorSide !== 'operator') throw denied();
  const fingerprint = interactionFingerprint({ command: 'decide', caseId, ...input, clientKey: undefined });
  const prior = await priorCommand(db, scope, order, input.clientKey, fingerprint);
  if (prior) return { ...await readMarketplaceServiceCaseTx(db, scope, order, prior, runtime), replay: true };
  const row = await caseRow(db, order, caseId);
  if (row.status !== 'open' || row.revision !== input.expectedRevision) throw conflict();
  const now = await runtime.clock(db);
  if (contentAvailable(scope, order, now)) {
    if (!input.reason || input.reasonCode === 'retained_receipt') {
      throw new MarketplaceInteractionError(400, 'Informe o fundamento e o motivo da decisão para este caso.');
    }
  } else if (input.reason || input.reasonCode !== 'retained_receipt') {
    throw new MarketplaceInteractionError(400, 'Para conteúdo removido, fundamente a decisão pelo comprovante e deixe o motivo textual vazio.');
  }
  await settleCase(db, scope, order, row, input, now, runtime);
  await recordCommand(db, scope, order, caseId, input.clientKey, 'decide', fingerprint);
  return { ...await readMarketplaceServiceCaseTx(db, scope, order, caseId, runtime), replay: false };
}

/** Materialize any suspension that preserved a refund before settling the case and the order together. */
export async function refundOpenMarketplaceCaseForCancellationTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
  intent: { clientKey: string; fingerprint: string }, runtime: MarketplaceServiceCaseRuntime,
) {
  const now = await runtime.clock(db);
  if (scope.actorSide !== 'client' || !scope.clientActive || !contentAvailable(scope, order, now)
    || order.status !== 'awaiting_inputs') return false;
  let row = (await db.query<CaseRow>(`SELECT ${header} FROM marketplace_service_cases
    WHERE org_id=$1 AND order_id=$2 AND status='open'`, [order.org_id, order.id])).rows[0];
  if (row) {
    if (!await refundProtected(db, order, row, now, runtime)) throw conflict();
    await materializeMarketplaceSuspensionRefundRightsTx(db, order, now);
  } else {
    if (!await hasPendingMarketplaceSuspensionRefundRightTx(db, order, now)) return false;
    await materializeMarketplaceSuspensionRefundRightsTx(db, order, now);
    row = (await db.query<CaseRow>(`SELECT ${header} FROM marketplace_service_cases
      WHERE org_id=$1 AND order_id=$2 AND status='open'`, [order.org_id, order.id])).rows[0];
    if (!row) throw conflict();
  }
  await settleCase(db, scope, order, row,
    { action: 'refund', grossCents: 'remaining', releasePayout: false, reasonCode: 'service_records' }, now, runtime, intent);
  return true;
}

export async function readMarketplaceServiceCaseRetentionTx(db: PoolClient, orderIds: string[], includeExpiredAccess = false) {
  const cases = (await db.query<{ id: string; revision: number }>(
    'SELECT id,revision FROM marketplace_service_cases WHERE order_id=ANY($1::uuid[]) ORDER BY id', [orderIds])).rows;
  const narratives = (await db.query<{ id: string }>(
    'SELECT id FROM marketplace_service_case_narratives WHERE order_id=ANY($1::uuid[]) ORDER BY id', [orderIds])).rows.map(row => row.id);
  const access = (await db.query<{ id: string }>(`SELECT id FROM marketplace_service_case_access_events
    WHERE order_id=ANY($1::uuid[]) OR ($2 AND occurred_at<=now()-interval '90 days') ORDER BY id`, [orderIds, includeExpiredAccess])).rows.map(row => row.id);
  return { cases, narratives, access };
}

export async function eraseMarketplaceServiceCaseContentTx(db: PoolClient, orderIds: string[], accessIds: string[] = []) {
  await db.query('DELETE FROM marketplace_service_case_narratives WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await db.query('DELETE FROM marketplace_service_case_access_events WHERE order_id=ANY($1::uuid[]) OR id=ANY($2::uuid[])', [orderIds, accessIds]);
}
