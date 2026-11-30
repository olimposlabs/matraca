import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';
import type { Database } from './db.js';
import { notifyMarketplaceMaterialReaders } from './marketplace-material-leases.js';

type MaterialScope = [orgId: string | null, userId: string | null];

export async function marketplaceMaterialRetentionSnapshot(client: PoolClient, scope: MaterialScope) {
  const materials = (await client.query<{ id: string; revision: number }>(`
    SELECT m.order_id AS id,m.revision FROM marketplace_order_materials m
    JOIN marketplace_orders o ON (o.org_id,o.id)=(m.org_id,m.order_id)
    WHERE ($1::uuid IS NULL AND o.content_expires_at<=now())
      OR (m.org_id=$1 AND ($2::uuid IS NULL OR m.client_id=$2 OR m.mentor_id=$2))
    ORDER BY m.order_id`, scope)).rows;
  const orderIds = materials.map(row => row.id);
  const access = (await client.query<{ id: string }>(`
    SELECT e.id FROM marketplace_material_access_events e
    WHERE e.order_id=ANY($3::uuid[]) OR ($1::uuid IS NULL AND e.created_at<=now()-interval '90 days')
      OR (e.org_id=$1 AND ($2::uuid IS NULL OR e.actor_user_id=$2 OR EXISTS(
        SELECT 1 FROM marketplace_orders o WHERE (o.org_id,o.id)=(e.org_id,e.order_id)
          AND $2 IN(o.client_id,o.mentor_id)
      )))
    ORDER BY e.id`, [...scope, orderIds])).rows;
  const leases = (await client.query<{ id: string }>(`
    SELECT id FROM marketplace_material_read_leases
    WHERE $1::uuid IS NULL AND lease_until<=now()-interval '24 hours' ORDER BY id`, [scope[0]])).rows;
  return { materials, access, leases };
}

/** The marking transaction makes new reads fail before a file is unlinked. */
export async function cancelMarketplaceMaterialReaders(
  client: PoolClient, recordingIds: string[], orderIds: string[],
) {
  if (!recordingIds.length && !orderIds.length) return;
  await client.query(`UPDATE marketplace_material_read_leases SET cancelled_at=clock_timestamp()
    WHERE (recording_id=ANY($1::uuid[]) OR order_id=ANY($2::uuid[])) AND closed_at IS NULL AND cancelled_at IS NULL`,
  [recordingIds, orderIds]);
}

/** Cancelled readers can still have an open handle until their in-process abort or durable lease expires. */
export async function waitForMarketplaceMaterialReaders(db: Database, recordingIds: string[], orderIds: string[]) {
  if (!recordingIds.length && !orderIds.length) return;
  // Local readers can close immediately. Other processes observe cancellation through the durable lease.
  await notifyMarketplaceMaterialReaders(db, { recordingIds, orderIds }).catch(() => {});
  const deadline = Date.now() + 6000;
  do {
    const active = (await db.query<{ reads: boolean }>(`SELECT EXISTS(
      SELECT 1 FROM marketplace_material_read_leases
      WHERE (recording_id=ANY($1::uuid[]) OR order_id=ANY($2::uuid[]))
        AND closed_at IS NULL AND lease_until>clock_timestamp()
    ) AS reads`, [recordingIds, orderIds])).rows[0].reads;
    if (!active) return;
    await delay(100);
  } while (Date.now() < deadline);
}

/** The schema owner has already entered privacy maintenance. The order and its finance survive. */
export async function eraseMarketplaceMaterialRetention(
  client: PoolClient, manifest: Awaited<ReturnType<typeof marketplaceMaterialRetentionSnapshot>>,
) {
  const orderIds = manifest.materials.map(row => row.id);
  if (orderIds.length) {
    await client.query('SELECT id FROM marketplace_orders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [orderIds]);
  }
  await client.query(`DELETE FROM marketplace_material_access_events WHERE order_id=ANY($1::uuid[]) OR id=ANY($2::uuid[])`,
    [orderIds, manifest.access.map(row => row.id)]);
  await client.query(`DELETE FROM marketplace_material_read_leases WHERE order_id=ANY($1::uuid[]) OR id=ANY($2::uuid[])`,
    [orderIds, manifest.leases.map(row => row.id)]);
  await client.query('DELETE FROM marketplace_material_commands WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_material_grants WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_order_materials WHERE order_id=ANY($1::uuid[])', [orderIds]);
}
