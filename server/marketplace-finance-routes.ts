import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import { withMarketplaceActor } from './marketplace-access-scope.js';
import { MarketplaceOrderError } from './marketplace-order-contract.js';
import { withMarketplaceOrder } from './marketplace-order-scope.js';
import type {
  MarketplaceFailedPayoutJob, MarketplaceFailedPayoutPage, MarketplaceFinanceEntry, MarketplaceFinanceTotals, MarketplaceMentorFinancePage,
} from './marketplace-finance-contract.js';
import { marketplacePayoutContextJoins, retryMarketplacePayoutTx } from './marketplace-payouts.js';
import { requireMentorOperator } from './mentor-profiles.js';

const pagination = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
}).strict();
const retryPath = z.object({ id: z.uuid() }).strict();
const retryBody = z.object({ expectedGeneration: z.number().int().min(1).max(2_147_483_646), clientKey: z.uuid() }).strict();
const operatorPath = '/api/backoffice/marketplace/payouts';

function cents(value: string) {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount)) throw new Error('Valor financeiro supera os limites do extrato.');
  return amount;
}

export async function registerMarketplaceFinance(app: FastifyInstance, payoutsEnabled = true) {
  app.get('/api/marketplace/me/finance', request => {
    const query = pagination.safeParse(request.query);
    if (!query.success) throw new MarketplaceOrderError(400, 'Confira os dados da consulta financeira.');
    const { page, pageSize } = query.data;
    return withMarketplaceActor(request, 'mentor', async (db, actor) => {
      const { rows: [row] } = await db.query<{
        captured: string; refunded: string; fee: string; net: string; awaiting: string; retained: string;
        failed: string; settled: string; compensation: string; entries: MarketplaceFinanceEntry[];
      }>(`WITH owned AS (
        SELECT o.id,o.org_id, NOT $4::boolean OR payout_context.blocked
          OR (payout_context.decision_withheld AND NOT payout_context.authorized) AS held,
          COALESCE(job.state='failed',false) AS failed
        FROM marketplace_orders o ${marketplacePayoutContextJoins}
        LEFT JOIN marketplace_payout_jobs job ON (job.org_id,job.order_id)=(o.org_id,o.id)
        WHERE (o.org_id,o.mentor_id)=($1,$2)
      ), movements AS (
        SELECT m.id,m.order_id,m.kind,m.gross_delta_cents,m.commission_delta_cents,m.mentor_delta_cents,
          0 AS payout_delta_cents,m.currency,m.created_at
        FROM marketplace_money_entries m JOIN owned o ON (o.org_id,o.id)=(m.org_id,m.order_id)
        UNION ALL
        SELECT p.id,p.order_id,CASE p.kind WHEN 'settlement' THEN 'payout_settled' ELSE 'payout_compensation' END,
          0,0,0,p.payout_delta_cents,p.currency,p.created_at
        FROM marketplace_payout_entries p JOIN owned o ON (o.org_id,o.id)=(p.org_id,p.order_id)
      ), balances AS (
        SELECT m.order_id,o.held,o.failed,
          COALESCE(SUM(m.gross_delta_cents) FILTER (WHERE m.kind='capture'),0) AS captured,
          COALESCE(-SUM(m.gross_delta_cents) FILTER (WHERE m.kind IN ('partial_refund','full_refund')),0) AS refunded,
          SUM(m.commission_delta_cents) AS fee,SUM(m.mentor_delta_cents) AS net,
          COALESCE(SUM(m.payout_delta_cents) FILTER (WHERE m.kind='payout_settled'),0) AS settled,
          COALESCE(-SUM(m.payout_delta_cents) FILTER (WHERE m.kind='payout_compensation'),0) AS compensation
        FROM movements m JOIN owned o ON o.id=m.order_id GROUP BY m.order_id,o.held,o.failed
      ), portion AS (
        SELECT id,order_id AS "orderId",kind,gross_delta_cents AS "grossDeltaCents",
          commission_delta_cents AS "commissionDeltaCents",mentor_delta_cents AS "mentorDeltaCents",
          payout_delta_cents AS "payoutDeltaCents",currency,created_at AS sort_at,
          to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
        FROM movements ORDER BY created_at DESC,id DESC LIMIT $5 OFFSET $6
      )
      SELECT COALESCE(SUM(captured),0) AS captured,COALESCE(SUM(refunded),0) AS refunded,
        COALESCE(SUM(fee),0) AS fee,COALESCE(SUM(net),0) AS net,
        COALESCE(SUM(net-settled+compensation) FILTER (WHERE NOT held AND NOT failed),0) AS awaiting,
        COALESCE(SUM(net-settled+compensation) FILTER (WHERE held AND NOT failed),0) AS retained,
        COALESCE(SUM(net-settled+compensation) FILTER (WHERE failed),0) AS failed,
        COALESCE(SUM(settled),0) AS settled,COALESCE(SUM(compensation),0) AS compensation,
        COALESCE((SELECT jsonb_agg(to_jsonb(portion)-'sort_at' ORDER BY sort_at DESC,id DESC) FROM portion),'[]'::jsonb) AS entries
      FROM balances`, [actor.org.id, actor.user.id, await app.marketplaceCalendarClock(db), payoutsEnabled, pageSize + 1, (page - 1) * pageSize]);
      const totals: MarketplaceFinanceTotals = {
        currency: 'BRL', capturedGrossCents: cents(row.captured), refundedGrossCents: cents(row.refunded),
        commissionCents: cents(row.fee), mentorNetCents: cents(row.net),
        awaitingPayoutCents: cents(row.awaiting), retainedPayoutCents: cents(row.retained),
        failedPayoutCents: cents(row.failed),
        settledPayoutCents: cents(row.settled), compensationCents: cents(row.compensation),
      };
      return { totals, entries: row.entries.slice(0, pageSize), page, pageSize,
        hasMore: row.entries.length > pageSize, simulated: true } satisfies MarketplaceMentorFinancePage;
    });
  });

  app.get(operatorPath + '/failed', request => {
    const query = pagination.safeParse(request.query);
    if (!query.success) throw new MarketplaceOrderError(400, 'Confira os dados da consulta de repasses.');
    const { page, pageSize } = query.data;
    return app.db.transaction(async db => {
      await requireMentorOperator(request, db);
      const { rows } = await db.query<Omit<MarketplaceFailedPayoutJob, 'failedAt'> & { failedAt: Date }>(`
        SELECT j.order_id AS "orderId",o.service_type AS "serviceType",j.attempts,j.generation,j.failed_at AS "failedAt"
        FROM marketplace_payout_jobs j JOIN marketplace_orders o ON (o.org_id,o.id)=(j.org_id,j.order_id)
        JOIN orgs tenant ON tenant.id=o.org_id AND tenant.kind='matraca'
        WHERE j.state='failed' ORDER BY j.failed_at DESC,j.order_id LIMIT $1 OFFSET $2`,
      [pageSize + 1, (page - 1) * pageSize]);
      return { jobs: rows.slice(0, pageSize).map(job => ({ ...job, failedAt: job.failedAt.toISOString() })),
        page, pageSize, hasMore: rows.length > pageSize } satisfies MarketplaceFailedPayoutPage;
    });
  });

  app.post(operatorPath + '/:id/retry', { bodyLimit: 2048 }, async request => {
    assertMutation(request);
    await requireMentorOperator(request);
    const path = retryPath.safeParse(request.params);
    const input = retryBody.safeParse(request.body);
    if (!path.success || !input.success) throw new MarketplaceOrderError(400, 'Confira os dados do reencaminhamento.');
    return withMarketplaceOrder(request, path.data.id, { write: true, allowOperator: true }, (db, scope, order) => {
      if (scope.actorSide !== 'operator') throw new MarketplaceOrderError(403, 'Use a área de operação.');
      return retryMarketplacePayoutTx(db, order, { ...input.data, actorOrgId: scope.actor.org.id, actorId: scope.actor.user.id },
        payoutsEnabled);
    });
  });
}
