import type { PoolClient } from 'pg';
import { MarketplaceOrderError } from './marketplace-order-contract.js';
import type { MarketplaceOrderRow } from './marketplace-order-scope.js';

type OrderKey = Pick<MarketplaceOrderRow, 'org_id' | 'id'>;

/** Order and case are locked by the caller. The decision and its authorization commit together. */
export async function authorizeMarketplacePayoutByDecisionTx(
  db: PoolClient, order: OrderKey, input: { caseId: string; decisionId: string },
) {
  const { rows: [decision] } = await db.query<{ decided_at: Date }>(`SELECT d.decided_at
    FROM marketplace_service_case_decisions d JOIN marketplace_service_cases c
      ON (c.org_id,c.order_id,c.id)=(d.org_id,d.order_id,d.case_id)
    WHERE (d.org_id,d.order_id,d.case_id,d.id)=($1,$2,$3,$4) AND d.release_payout AND c.status='resolved'`,
  [order.org_id, order.id, input.caseId, input.decisionId]);
  if (!decision) throw new MarketplaceOrderError(409, 'O repasse exige decisão que autorize a liquidação.');
  await db.query("SELECT queue_marketplace_payout($1,$2,'decision',$3,$4)",
    [order.org_id, order.id, input.decisionId, decision.decided_at]);
}

/** Call after the refund entry, with the same order and payment locks. */
export async function compensateMarketplacePayoutTx(db: PoolClient, order: OrderKey, refundEntryId: string) {
  await db.query(`INSERT INTO marketplace_payout_entries
    (org_id,order_id,kind,payout_delta_cents,currency,source_money_entry_id,reverses_payout_entry_id)
    SELECT p.org_id,p.order_id,'compensation',(remaining.mentor_net-paid.payout_net)::int,p.currency,$3,p.id
    FROM marketplace_payout_entries p
    CROSS JOIN LATERAL (SELECT SUM(m.mentor_delta_cents) AS mentor_net FROM marketplace_money_entries m
      WHERE (m.org_id,m.order_id)=(p.org_id,p.order_id)) remaining
    CROSS JOIN LATERAL (SELECT SUM(e.payout_delta_cents) AS payout_net FROM marketplace_payout_entries e
      WHERE (e.org_id,e.order_id)=(p.org_id,p.order_id)) paid
    WHERE (p.org_id,p.order_id)=($1,$2) AND p.kind='settlement' AND paid.payout_net>remaining.mentor_net
    ON CONFLICT (org_id,order_id,kind,source_money_entry_id) DO NOTHING`, [order.org_id, order.id, refundEntryId]);
}

// Both consumers use alias o for the authorized order and read the same current hold rules.
// An older acceptance cannot undo a later decision withholding payout. A new acceptance after resumption can.
export const marketplacePayoutContextJoins = `
  JOIN orgs payout_org ON payout_org.id=o.org_id
  JOIN users payout_mentor ON (payout_mentor.org_id,payout_mentor.id)=(o.org_id,o.mentor_id)
  LEFT JOIN mentor_applications payout_application ON (payout_application.org_id,payout_application.user_id)=(o.org_id,o.mentor_id)
  LEFT JOIN LATERAL (
    SELECT d.id,d.decided_at,d.release_payout FROM marketplace_service_case_decisions d
    WHERE (d.org_id,d.order_id)=(o.org_id,o.id)
    ORDER BY d.decided_at DESC,d.id DESC LIMIT 1
  ) last_decision ON true
  CROSS JOIN LATERAL (
    SELECT
      NOT (payout_org.kind='matraca' AND payout_org.status='active' AND payout_org.privacy_erasure_started_at IS NULL
        AND payout_mentor.status='active' AND payout_mentor.archived_at IS NULL AND payout_mentor.privacy_erasure_started_at IS NULL
        AND 'mentor'=ANY(payout_mentor.roles) AND payout_application.status IS NOT DISTINCT FROM 'approved')
      OR EXISTS (SELECT 1 FROM marketplace_service_cases c WHERE (c.org_id,c.order_id)=(o.org_id,o.id) AND c.status='open')
        AS blocked,
      EXISTS (SELECT 1 FROM marketplace_payout_authorizations a
        WHERE (a.org_id,a.order_id)=(o.org_id,o.id)
          AND (a.kind='acceptance' AND o.status='awaiting_inputs'
            AND (last_decision.id IS NULL OR a.authorized_at>last_decision.decided_at)
            OR a.kind='decision' AND a.source_id=last_decision.id AND last_decision.release_payout))
        AS authorized,
      last_decision.id IS NOT NULL AND NOT last_decision.release_payout AS decision_withheld
  ) payout_context`;
