import type { PoolClient } from 'pg';

type Revision = { id: string; revision: number };

export async function readMarketplaceReputationRetentionTx(db: PoolClient, orderIds: string[]) {
  if (!orderIds.length) return { reviews: [], reports: [] };
  const reviews = (await db.query<Revision>(
    'SELECT id,revision FROM marketplace_reputations WHERE order_id=ANY($1::uuid[]) AND removed_at IS NULL ORDER BY id',
    [orderIds])).rows;
  const reports = (await db.query<Revision>(
    'SELECT id,revision FROM marketplace_reputation_reports WHERE order_id=ANY($1::uuid[]) AND description IS NOT NULL ORDER BY id',
    [orderIds])).rows;
  return { reviews, reports };
}

/** Caller owns the order locks and has entered privacy maintenance as schema owner. */
export async function eraseMarketplaceReputationContentTx(db: PoolClient, orderIds: string[]) {
  if (!orderIds.length) return;
  await db.query(`UPDATE marketplace_reputations SET removed_at=clock_timestamp(),hidden_by_report_id=NULL,
    hidden_reply_by_report_id=NULL,revision=revision+1 WHERE order_id=ANY($1::uuid[]) AND removed_at IS NULL`, [orderIds]);
  await db.query(`UPDATE marketplace_reputation_versions SET rating=NULL,comment=NULL,reply=NULL
    WHERE order_id=ANY($1::uuid[]) AND rating IS NOT NULL`, [orderIds]);
  await db.query(`UPDATE marketplace_reputation_reports SET description=NULL,revision=revision+1,
    closed_at=COALESCE(closed_at,clock_timestamp()) WHERE order_id=ANY($1::uuid[]) AND description IS NOT NULL`, [orderIds]);
  await db.query(`UPDATE marketplace_reputation_commands SET fingerprint=NULL,decision_reason=NULL
    WHERE order_id=ANY($1::uuid[]) AND fingerprint IS NOT NULL`, [orderIds]);
}
