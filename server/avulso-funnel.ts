import type { PoolClient } from 'pg';
import type { MarketplaceService } from './marketplace-access.js';

export type AvulsoMetricOrigin = 'synthetic' | 'observed' | 'unknown';
export type AvulsoFunnelStage =
  | 'onboarding_completed' | 'recording_saved' | 'task_completed'
  | 'evaluation_requested' | 'evaluation_completed' | 'openai_call'
  | 'request_published' | 'proposal_selected' | 'checkout_started' | 'checkout_paid'
  | 'meeting_confirmed' | 'service_delivered' | 'service_accepted'
  | 'simulated_capture' | 'simulated_refund' | 'simulated_payout' | 'simulated_compensation';

export interface AvulsoFunnelRow {
  origin: AvulsoMetricOrigin;
  stage: AvulsoFunnelStage;
  provider: 'mock' | 'openai' | null;
  serviceType: MarketplaceService | null;
  acquisition: 'offer' | 'selection' | null;
  count: number;
  amountCents: string | null;
}

export interface AvulsoFunnel {
  period: { from: string; through: string; timeZone: 'America/Sao_Paulo' };
  groups: AvulsoFunnelRow[];
  actualProviderCostCents: null;
}

export function avulsoMetricsDatabaseUrl(databaseUrl: string, origin: AvulsoMetricOrigin) {
  const url = new URL(databaseUrl);
  const options = url.searchParams.get('options');
  url.searchParams.set('options', [options, '-c matraca.avulso_origin=' + origin].filter(Boolean).join(' '));
  return url.href;
}

export async function readAvulsoFunnel(client: PoolClient, orgId: string, bounds: {
  from: string; through: string; start: Date; end: Date;
}): Promise<AvulsoFunnel> {
  const { rows } = await client.query<AvulsoFunnelRow>(`
    SELECT origin,stage,provider,service_type AS "serviceType",acquisition,count(*)::int AS count,
      sum(amount_cents)::text AS "amountCents"
    FROM avulso_funnel_events WHERE org_id=$1 AND occurred_at>=$2 AND occurred_at<$3
    GROUP BY origin,stage,provider,service_type,acquisition
    ORDER BY origin,stage,provider,service_type,acquisition`, [orgId, bounds.start, bounds.end]);
  return {
    period: { from: bounds.from, through: bounds.through, timeZone: 'America/Sao_Paulo' },
    groups: rows, actualProviderCostCents: null,
  };
}
