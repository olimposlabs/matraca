import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { assertMutation, type AuthIdentity } from './auth.js';
import { MentorProfileError, requireMentorOperator, withMentorOperator } from './mentor-profiles.js';
import {
  marketplaceCurationKinds, marketplaceCurationReasons, type MarketplaceCurationDecision,
  type MarketplaceCurationHistory, type MarketplaceCurationItem, type MarketplaceCurationKind,
  type MarketplaceCurationPage, type MarketplaceCurationResult,
} from './marketplace-curation-contract.js';
import { marketplaceCurationState, readMarketplaceCurationState, type CurationEventRow } from './marketplace-curation-state.js';

const paramsSchema = z.object({ kind: z.enum(marketplaceCurationKinds), id: z.uuid() }).strict();
const pagination = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
}).strict();
const listSchema = pagination.extend({
  kind: z.enum(marketplaceCurationKinds).default('profile'),
  q: z.string().trim().max(100).optional(),
  visibility: z.enum(['all', 'hidden', 'available']).default('all'),
});
const eventSchema = z.object({
  clientKey: z.uuid(),
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  expectedPublicationVersion: z.number().int().min(1).max(2_147_483_647),
});
const commandSchema = z.discriminatedUnion('action', [
  eventSchema.extend({ action: z.literal('hide'), reasonCode: z.enum(marketplaceCurationReasons.hide) }).strict(),
  eventSchema.extend({ action: z.literal('restore'), reasonCode: z.enum(marketplaceCurationReasons.restore) }).strict(),
]);
type CurationCommand = z.infer<typeof commandSchema>;
type TargetIdentity = { id: string; org_id: string; owner_id: string };
type TargetLabel = { id: string; title: string | null; status: string };
type TargetRow = TargetIdentity & TargetLabel & { publication_version: number; publication_summary: string | null };
type HistoryRow = CurationEventRow & { actor_id: string; publication_version: number };
type ErasureScope = { orgId: string | null; userId: string | null; offerIds: readonly string[]; requestIds: readonly string[] };

const missing = () => new MentorProfileError(404, 'Item de curadoria não encontrado.');
const conflict = () => new MentorProfileError(409, 'A decisão ou o estado de curadoria mudou. Atualize antes de continuar.');

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new MentorProfileError(400, 'Confira os dados da decisão de curadoria.');
  return parsed.data;
}

const targetSql: Record<MarketplaceCurationKind, string> = {
  profile: `SELECT p.user_id AS id,p.org_id,p.user_id AS owner_id,p.published->>'displayName' AS title,a.status,
      p.published_revision AS publication_version,p.published->>'bio' AS publication_summary
    FROM mentor_profiles p
    JOIN mentor_applications a ON (a.org_id,a.user_id)=(p.org_id,p.user_id)
    JOIN users owner ON (owner.org_id,owner.id)=(p.org_id,p.user_id)
    JOIN orgs tenant ON tenant.id=p.org_id
    WHERE p.published IS NOT NULL AND 'mentor'=ANY(owner.roles)`,
  offer: `SELECT o.id,o.org_id,o.mentor_id AS owner_id,v.title,o.status,
      o.published_version AS publication_version,v.description AS publication_summary
    FROM mentor_offers o
    JOIN mentor_offer_versions v ON (v.org_id,v.offer_id,v.mentor_id,v.version)=(o.org_id,o.id,o.mentor_id,o.published_version)
    JOIN users owner ON (owner.org_id,owner.id)=(o.org_id,o.mentor_id)
    JOIN orgs tenant ON tenant.id=o.org_id
    WHERE 'mentor'=ANY(owner.roles)`,
  request: `SELECT r.id,r.org_id,r.client_id AS owner_id,v.summary->>'title' AS title,
      CASE WHEN r.status IN ('open','selection_reserved','paused') AND r.expires_at<=clock_timestamp()
        THEN 'expired' ELSE r.status END AS status,r.published_version AS publication_version,
      v.summary->>'objective' AS publication_summary
    FROM marketplace_requests r
    JOIN marketplace_request_versions v ON (v.org_id,v.request_id,v.client_id,v.version)=(r.org_id,r.id,r.client_id,r.published_version)
    JOIN users owner ON (owner.org_id,owner.id)=(r.org_id,r.client_id)
    JOIN orgs tenant ON tenant.id=r.org_id
    WHERE 'student'=ANY(owner.roles) AND r.created_at>clock_timestamp()-interval '365 days'`,
};
const activeTargetSql = (kind: MarketplaceCurationKind) => `${targetSql[kind]}
  AND owner.status='active' AND owner.archived_at IS NULL AND owner.privacy_erasure_started_at IS NULL
  AND tenant.kind='matraca' AND tenant.status='active' AND tenant.privacy_erasure_started_at IS NULL`;

function item(kind: MarketplaceCurationKind, target: TargetLabel, curation: MarketplaceCurationItem['curation']): MarketplaceCurationItem {
  return { id: target.id, kind, title: target.title ?? 'Publicação sem título', status: target.status, curation };
}

function decision(row: HistoryRow): MarketplaceCurationDecision {
  return { revision: row.revision, publicationVersion: row.publication_version, action: row.action, reasonCode: row.reason_code,
    decidedAt: row.decided_at.toISOString(), actorId: row.actor_id };
}

async function withCurationTarget<T>(
  request: FastifyRequest, kind: MarketplaceCurationKind, id: string, write: boolean,
  run: (db: PoolClient, actor: AuthIdentity, target: TargetRow) => Promise<T>,
) {
  await requireMentorOperator(request);
  const source = `FROM (${activeTargetSql(kind)}) target WHERE target.id=$1`;
  const initial = (await request.server.db.query<TargetIdentity>(`SELECT id,org_id,owner_id ${source}`, [id])).rows[0];
  if (!initial) throw missing();
  async function lockedTarget(db: PoolClient, actor: AuthIdentity) {
    const target = (await db.query<TargetRow>(`SELECT * ${source} AND target.org_id=$2 AND target.owner_id=$3`, [id, initial.org_id, initial.owner_id])).rows[0];
    if (!target) throw missing();
    return run(db, actor, target);
  }
  const lock = write ? 'FOR UPDATE' : 'FOR SHARE';
  if (kind !== 'request') {
    return withMentorOperator(request, initial.owner_id, kind === 'profile' && write, async (db, actor, mentor) => {
      if (mentor.orgId !== initial.org_id) throw missing();
      if (kind === 'offer') {
        await db.query(`SELECT id FROM mentor_offers WHERE (org_id,id,mentor_id)=($1,$2,$3) ${lock}`,
          [initial.org_id, id, initial.owner_id]);
      }
      return lockedTarget(db, actor);
    });
  }
  return request.server.db.transaction(async db => {
    await db.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))', [initial.org_id]);
    const actor = await requireMentorOperator(request, db);
    await db.query(`SELECT u.id FROM users u JOIN orgs o ON o.id=u.org_id
      WHERE (u.org_id,u.id)=($1,$2) FOR SHARE OF u,o`, [initial.org_id, initial.owner_id]);
    await db.query(`SELECT id FROM marketplace_requests WHERE (org_id,id,client_id)=($1,$2,$3) ${lock}`,
      [initial.org_id, id, initial.owner_id]);
    return lockedTarget(db, actor);
  });
}

async function listCuration(request: FastifyRequest, filter: z.infer<typeof listSchema>): Promise<MarketplaceCurationPage> {
  return request.server.db.transaction(async db => {
    await requireMentorOperator(request, db);
    const { kind, page, pageSize, visibility } = filter;
    const q = filter.q?.normalize('NFC').replace(/[\\%_]/g, '\\$&') || null;
    const { rows } = await db.query<TargetLabel & { latest: boolean } & CurationEventRow>(`
      SELECT target.id,target.title,target.status,ev.revision IS NOT NULL AS latest,ev.revision,ev.action,ev.reason_code,ev.decided_at
      FROM (${activeTargetSql(kind)}) target
      LEFT JOIN LATERAL (
        SELECT revision,action,reason_code,decided_at FROM marketplace_curation_events
        WHERE (org_id,target_kind,target_id)=(target.org_id,$1,target.id)
        ORDER BY revision DESC LIMIT 1
      ) ev ON true
      WHERE ($2::text IS NULL OR target.id::text=$2 OR target.title ILIKE '%'||$2||'%' ESCAPE '\\')
        AND ($3='all' OR ($3='hidden')=COALESCE(ev.action='hide',false))
      ORDER BY COALESCE(ev.action='hide',false) DESC,lower(target.title),target.id
      LIMIT $4 OFFSET $5`, [kind, q, visibility, pageSize + 1, (page - 1) * pageSize]);
    return {
      items: rows.slice(0, pageSize).map(row => item(kind, row, marketplaceCurationState(row.latest ? row : undefined))),
      page, pageSize, hasMore: rows.length > pageSize,
    };
  });
}

async function readCurationHistory(
  db: PoolClient, kind: MarketplaceCurationKind, target: TargetRow, page: number, pageSize: number, canChange: boolean,
): Promise<MarketplaceCurationHistory> {
  const { rows } = await db.query<HistoryRow>(`SELECT revision,publication_version,action,reason_code,decided_at,actor_id
    FROM marketplace_curation_events WHERE (org_id,target_kind,target_id)=($1,$2,$3)
    ORDER BY revision DESC LIMIT $4 OFFSET $5`, [target.org_id, kind, target.id, pageSize + 1, (page - 1) * pageSize]);
  const current = page === 1 ? marketplaceCurationState(rows[0]) : await readMarketplaceCurationState(db, target.org_id, kind, target.id);
  return { item: item(kind, target, current), canChange, decisions: rows.slice(0, pageSize).map(decision),
    publication: { version: target.publication_version, summary: target.publication_summary ?? '' },
    page, pageSize, hasMore: rows.length > pageSize };
}

async function decideCuration(
  db: PoolClient, actor: AuthIdentity, kind: MarketplaceCurationKind, target: TargetRow, input: CurationCommand,
): Promise<MarketplaceCurationResult> {
  const current = await readMarketplaceCurationState(db, target.org_id, kind, target.id);
  const replay = (await db.query<HistoryRow>(`SELECT revision,publication_version,action,reason_code,decided_at,actor_id
    FROM marketplace_curation_events WHERE (org_id,target_kind,target_id,client_key)=($1,$2,$3,$4)`, [target.org_id, kind, target.id, input.clientKey])).rows[0];
  if (replay) {
    if (replay.actor_id !== actor.user.id || replay.revision !== input.expectedRevision + 1
      || replay.publication_version !== input.expectedPublicationVersion
      || replay.action !== input.action || replay.reason_code !== input.reasonCode) throw conflict();
    return { item: item(kind, target, current), decision: decision(replay), replay: true };
  }
  if (current.revision !== input.expectedRevision || target.publication_version !== input.expectedPublicationVersion
    || current.hidden === (input.action === 'hide')) throw conflict();

  const { rows: [saved] } = await db.query<HistoryRow>(`INSERT INTO marketplace_curation_events
    (org_id,target_kind,target_id,owner_id,revision,publication_version,action,reason_code,actor_org_id,actor_id,client_key)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING revision,publication_version,action,reason_code,decided_at,actor_id`,
  [target.org_id, kind, target.id, target.owner_id, current.revision + 1, target.publication_version,
    input.action, input.reasonCode, actor.org.id, actor.user.id, input.clientKey]);
  return { item: item(kind, target, marketplaceCurationState(saved)), decision: decision(saved), replay: false };
}

const erasureWhere = `($1::uuid IS NULL OR org_id=$1)
  AND (($1::uuid IS NOT NULL AND ($2::uuid IS NULL OR owner_id=$2))
    OR (target_kind='offer' AND target_id=ANY($3::uuid[]))
    OR (target_kind='request' AND target_id=ANY($4::uuid[])))`;

export async function marketplaceCurationErasureSnapshotTx(db: PoolClient, scope: ErasureScope) {
  const { rows } = await db.query<{ kind: MarketplaceCurationKind; id: string; orgId: string; revision: number; count: number }>(`
    SELECT target_kind AS kind,target_id AS id,org_id AS "orgId",max(revision)::int AS revision,count(*)::int AS count
    FROM marketplace_curation_events WHERE ${erasureWhere}
    GROUP BY org_id,target_kind,target_id ORDER BY org_id,target_kind,target_id`,
  [scope.orgId, scope.userId, scope.offerIds, scope.requestIds]);
  return rows;
}

export async function purgeMarketplaceCurationTx(db: PoolClient, scope: ErasureScope) {
  await db.query(`DELETE FROM marketplace_curation_events WHERE ${erasureWhere}`,
    [scope.orgId, scope.userId, scope.offerIds, scope.requestIds]);
}

export async function registerMarketplaceCuration(app: FastifyInstance, changesEnabled = true) {
  const base = '/api/backoffice/marketplace/curation';
  app.get(base, request => listCuration(request, parse(listSchema, request.query)));
  app.get(`${base}/:kind/:id`, request => {
    const { kind, id } = parse(paramsSchema, request.params);
    const { page, pageSize } = parse(pagination, request.query);
    return withCurationTarget(request, kind, id, false, (db, _actor, target) => readCurationHistory(db, kind, target, page, pageSize, changesEnabled));
  });
  if (!changesEnabled) return;
  app.post(`${base}/:kind/:id`, { bodyLimit: 2048 }, async (request, reply) => {
    assertMutation(request);
    const { kind, id } = parse(paramsSchema, request.params);
    const input = parse(commandSchema, request.body);
    const result = await withCurationTarget(request, kind, id, true, (db, actor, target) => decideCuration(db, actor, kind, target, input));
    return reply.code(result.replay ? 200 : 201).send(result);
  });
}
