import { open } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import type { FastifyRequest } from 'fastify';
import type { Database } from './db.js';
import { MarketplaceMaterialError } from './marketplace-material-contract.js';
import type { MarketplaceServiceAvailability } from './marketplace-access.js';
import { withMarketplaceMaterialAccess, type MarketplaceMaterialAccess, type MaterialRecordingRow } from './marketplace-material-access.js';

export const MATERIAL_READER_LIMITS = Object.freeze({ leaseMs: 5000, renewMs: 1000, maximumMs: 600000, global: 16, actor: 4 });
interface LeaseRow { id: string; lease_until: Date; hard_expires_at: Date; server_now: Date }
export interface MarketplaceMaterialReader {
  id: string; access: MarketplaceMaterialAccess; size: number; closed: boolean;
  stream(range: { start: number; end: number }): Readable;
  close(): Promise<void>;
}
export interface MaterialSource {
  size: number;
  stream(range: { start: number; end: number }): Readable;
  close(): Promise<void>;
}
export type OpenMaterialSource = (recording: MaterialRecordingRow) => Promise<MaterialSource>;
const readers = new Map<string, MarketplaceMaterialReader>();
const noAccess = () => new MarketplaceMaterialError(403, 'O acesso a este material foi encerrado.');

async function openLocalMaterial(request: FastifyRequest, recording: MaterialRecordingRow): Promise<MaterialSource> {
  const fd = await open(request.server.storage.path(recording.object_key), 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new MarketplaceMaterialError(404, 'A mídia não está disponível.');
    throw error;
  });
  try {
    const info = await fd.stat();
    if (!info.isFile()) throw new MarketplaceMaterialError(404, 'A mídia não está disponível.');
    return { size: info.size, stream: range => fd.createReadStream({ ...range, autoClose: false }), close: () => fd.close() };
  } catch (error) {
    await fd.close().catch(() => {});
    throw error;
  }
}

/** No HTTP identity or file path is exposed through a lease. The callback opens only under the existing grant/recording locks. */
export async function openMarketplaceMaterialReader(request: FastifyRequest, target: { orderId: string; grantId: string },
  services: MarketplaceServiceAvailability, openSource: OpenMaterialSource = recording => openLocalMaterial(request, recording),
): Promise<MarketplaceMaterialReader> {
  let source: MaterialSource | undefined, reader: MarketplaceMaterialReader | undefined;
  try {
    reader = await withMarketplaceMaterialAccess(request, { ...target, action: 'media' }, async (client, access) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_database()||':'||current_schema()||':material-readers',54))");
      const counts = (await client.query<{ total: number; actor: number }>(`SELECT count(*)::int total,
        count(*) FILTER(WHERE actor_org_id=$1 AND actor_user_id=$2)::int actor FROM marketplace_material_read_leases
        WHERE closed_at IS NULL AND cancelled_at IS NULL AND lease_until>clock_timestamp()`, [access.scope.actor.org.id, access.scope.actor.user.id])).rows[0];
      if (counts.total >= MATERIAL_READER_LIMITS.global || counts.actor >= MATERIAL_READER_LIMITS.actor) {
        throw new MarketplaceMaterialError(429, 'Feche outro material antes de iniciar uma nova leitura.');
      }
      const lease = (await client.query<LeaseRow>(`INSERT INTO marketplace_material_read_leases
        (org_id,order_id,grant_id,recording_id,actor_org_id,actor_user_id,started_at,hard_expires_at,lease_until,renewed_at)
        SELECT $1,$2,$3,$4,$5,$6,t.at,least($7::timestamptz,t.at+interval '10 minutes'),least($7::timestamptz,t.at+interval '5 seconds'),t.at
        FROM(SELECT clock_timestamp() AS at)t WHERE $7::timestamptz>t.at
        RETURNING id,lease_until,hard_expires_at,clock_timestamp() AS server_now`,
      [access.scope.orgId, access.order.id, access.grant.id, access.resource.recordingId,
        access.scope.actor.org.id, access.scope.actor.user.id, access.expiresAt])).rows[0];
      if (!lease) throw noAccess();
      const handle = source = await openSource(access.resource.recording);
      if (handle.size !== Number(access.resource.recording.byte_length)) throw new MarketplaceMaterialError(404, 'A mídia não está disponível.');
      const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
      if (lease.lease_until <= now || lease.hard_expires_at <= now) throw noAccess();
      lease.server_now = now;
      let stream: Readable | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
      let renewing = false, finished: Promise<void> | undefined;
      const result: MarketplaceMaterialReader = {
        id: lease.id, access, size: handle.size, closed: false,
        stream(range) {
          if (result.closed || stream) throw noAccess();
          stream = handle.stream(range);
          stream.on('error', () => {});
          stream.once('close', () => { void result.close(); });
          stream.once('end', () => { void result.close(); });
          return stream;
        },
        close() {
          if (finished) return finished;
          result.closed = true; clearTimeout(deadline); clearInterval(heartbeat); readers.delete(result.id);
          stream?.destroy();
          finished = (async () => {
            await handle.close().catch(() => {});
            await request.server.db.query(`UPDATE marketplace_material_read_leases SET closed_at=clock_timestamp()
              WHERE id=$1 AND closed_at IS NULL`, [result.id]).catch(() => {});
          })();
          return finished;
        },
      };
      const arm = (row: LeaseRow, elapsed = 0) => {
        clearTimeout(deadline);
        const remaining = Math.max(0, row.lease_until.getTime() - row.server_now.getTime() - elapsed);
        deadline = setTimeout(() => { void result.close(); }, remaining); deadline.unref();
      };
      reader = result;
      readers.set(result.id, result); arm(lease);
      const heartbeat = setInterval(() => {
        if (result.closed || renewing) return;
        renewing = true;
        const begun = performance.now();
        void withMarketplaceMaterialAccess(request, { ...target, action: 'media' }, async (renewClient) => {
          const renewed = (await renewClient.query<LeaseRow>(`UPDATE marketplace_material_read_leases
            SET lease_until=least(hard_expires_at,clock_timestamp()+interval '5 seconds'),renewed_at=clock_timestamp()
            WHERE id=$1 AND closed_at IS NULL AND cancelled_at IS NULL AND lease_until>clock_timestamp() AND hard_expires_at>clock_timestamp()
            RETURNING id,lease_until,hard_expires_at,clock_timestamp() AS server_now`, [result.id])).rows[0];
          if (!renewed) throw noAccess();
          return renewed;
        }, services).then(row => {
          if (!result.closed) arm(row, performance.now() - begun);
        }).catch(() => result.close()).finally(() => { renewing = false; });
      }, MATERIAL_READER_LIMITS.renewMs); heartbeat.unref();
      return result;
    }, services);
    if (reader.closed) throw noAccess();
    return reader;
  } catch (error) {
    if (reader) await reader.close();
    else if (source) await source.close().catch(() => {});
    throw error;
  }
}

/** Caller commits durable cancellation first. A CLI in another process is still bounded by lease renewal/deadline. */
export async function notifyMarketplaceMaterialReaders(db: Database, scope: {
  grantIds?: readonly string[]; recordingIds?: readonly string[]; orderIds?: readonly string[];
}): Promise<void> {
  if (!scope.grantIds?.length && !scope.recordingIds?.length && !scope.orderIds?.length) return;
  const active = (await db.query<{ id: string }>(`SELECT id FROM marketplace_material_read_leases
    WHERE grant_id=ANY($1::uuid[]) OR recording_id=ANY($2::uuid[]) OR order_id=ANY($3::uuid[])`,
  [scope.grantIds ?? [], scope.recordingIds ?? [], scope.orderIds ?? []])).rows;
  await Promise.all(active.map(row => readers.get(row.id)?.close()));
}

export async function closeMarketplaceMaterialReaders(db: Database): Promise<void> {
  const known = [...readers.keys()];
  if (!known.length) return;
  const owned = (await db.query<{ id: string }>('SELECT id FROM marketplace_material_read_leases WHERE id=ANY($1::uuid[])', [known])).rows;
  await Promise.all(owned.map(row => readers.get(row.id)?.close()));
}
