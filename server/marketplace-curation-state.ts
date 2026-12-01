import type { EducationQuery } from './permissions.js';
import type {
  MarketplaceCurationAction, MarketplaceCurationKind, MarketplaceCurationReason, MarketplaceCurationState,
} from './marketplace-curation-contract.js';

export interface CurationEventRow {
  revision: number;
  action: MarketplaceCurationAction;
  reason_code: MarketplaceCurationReason;
  decided_at: Date;
}

export function marketplaceCurationState(row?: CurationEventRow): MarketplaceCurationState {
  return {
    hidden: row?.action === 'hide',
    revision: row?.revision ?? 0,
    reasonCode: row?.reason_code ?? null,
    decidedAt: row?.decided_at.toISOString() ?? null,
  };
}

// The SQL arguments are fragments chosen at call sites, never user input.
export function marketplaceCurationAllowsSql(kind: MarketplaceCurationKind, org: string, target: string, since?: string) {
  return `COALESCE((SELECT curation_event.action='restore'${since ? ` AND curation_event.last_hidden_at<${since}` : ''}
    FROM marketplace_curation_events curation_event
    WHERE curation_event.org_id=${org} AND curation_event.target_kind='${kind}' AND curation_event.target_id=${target}
    ORDER BY curation_event.revision DESC LIMIT 1),true)`;
}

// The checkout admission and the work queue use the same source and history rule.
export const marketplaceOrderCurationAllowsSql = `
  ${marketplaceCurationAllowsSql('profile', 'o.org_id', 'o.mentor_id', 'o.created_at')}
  AND ${marketplaceCurationAllowsSql('offer', 'o.org_id', 'o.offer_id', 'o.created_at')}
  AND ${marketplaceCurationAllowsSql('request', 'o.org_id', 'o.request_id', 'o.created_at')}`;

export async function readMarketplaceCurationStates(
  db: EducationQuery, orgId: string, kind: MarketplaceCurationKind, ids: string[],
) {
  if (!ids.length) return new Map<string, MarketplaceCurationState>();
  const { rows } = await db.query<CurationEventRow & { target_id: string }>(`
    SELECT DISTINCT ON (target_id) target_id,revision,action,reason_code,decided_at
    FROM marketplace_curation_events
    WHERE org_id=$1 AND target_kind=$2 AND target_id=ANY($3::uuid[])
    ORDER BY target_id,revision DESC`, [orgId, kind, ids]);
  return new Map(rows.map(row => [row.target_id, marketplaceCurationState(row)]));
}

export async function readMarketplaceCurationState(db: EducationQuery, orgId: string, kind: MarketplaceCurationKind, id: string) {
  return (await readMarketplaceCurationStates(db, orgId, kind, [id])).get(id) ?? marketplaceCurationState();
}
