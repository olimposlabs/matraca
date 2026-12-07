import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import { mailboxRoot } from './auth.js';
import type { Database } from './db.js';
import { cancelEvaluationInTransaction } from './evaluation/worker.js';
import { dueMentorAsset, retireMentorAssets } from './mentor-asset-retention.js';
import { eraseMarketplaceRetention, flagMarketplaceReviewsWithExpiredMedia, marketplaceRetentionSnapshot } from './marketplace-retention.js';
import {
  cancelMarketplaceMaterialReaders, eraseMarketplaceMaterialRetention, marketplaceMaterialRetentionSnapshot,
  waitForMarketplaceMaterialReaders,
} from './marketplace-material-retention.js';
import { subjectOfSensitiveEvent } from './sensitive-access.js';
import type { LocalStorage } from './storage.js';
import { eraseRecordingUploads } from './recording-uploads.js';

export type PrivacyScope = { orgId?: string; studentId?: string; userId?: string };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const day = 24 * 60 * 60 * 1000;
const scopeSql = '(($1::uuid IS NULL OR org_id=$1) AND ($2::uuid IS NULL OR student_id=$2))';
const userScopeSql = 'org_id=$1 AND ($2::uuid IS NULL OR id=$2)';
const activeRequest = "status IN ('queued','processing')";
const reportAge = "($1::uuid IS NOT NULL OR created_at<=now()-interval '365 days')";
const subjectId = (scope: PrivacyScope) => scope.userId ?? scope.studentId;
const filters = (scope: PrivacyScope): [string | null, string | null] => [scope.orgId ?? null, subjectId(scope) ?? null];

async function scanMailbox(storage: LocalStorage, scope: PrivacyScope, targetEmail: string | undefined, now: number) {
  const root = mailboxRoot(storage.root);
  const directories = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const selected: string[] = [];
  for (const dir of directories) {
    if (!dir.isDirectory() || !uuid.test(dir.name) || (scope.orgId && dir.name !== scope.orgId)) continue;
    const folder = join(root, dir.name);
    for (const file of await readdir(folder, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.json') || !uuid.test(file.name.slice(0, -5))) continue;
      const path = join(folder, file.name);
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ELOOP') return null;
        throw error;
      });
      if (!handle) continue;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 64 * 1024) continue;
        const raw = await handle.readFile('utf8');
        let metadata: { expiresAt?: string; to?: string; orgId?: string; userId?: string } | null;
        try { metadata = JSON.parse(raw); } catch { continue; }
        if (metadata?.orgId !== dir.name) continue;
        const expired = typeof metadata.expiresAt === 'string' && Date.parse(metadata.expiresAt) <= now - day;
        const recipient = metadata.userId === subjectId(scope) || metadata.to === targetEmail;
        if (subjectId(scope) ? recipient : scope.orgId || expired) selected.push(path);
      } finally { await handle.close(); }
    }
  }
  return selected.sort();
}

type Target = { id: string; email: string };
async function targets(client: PoolClient, scope: PrivacyScope) {
  if (!scope.orgId) return [];
  const org = await client.query("SELECT id FROM orgs WHERE id=$1 AND kind<>'backoffice'", [scope.orgId]);
  if (!org.rowCount) throw new Error('Organização disponível para limpeza não encontrada.');
  const users = (await client.query<Target>(`SELECT id,email FROM users WHERE ${userScopeSql}
    AND (NOT $3::boolean OR 'student'=ANY(roles)) ORDER BY id`, [...filters(scope), !!scope.studentId])).rows;
  if (scope.studentId && !users.length) throw new Error('Aluno não encontrado nesta organização.');
  if (scope.userId && !users.length) throw new Error('Conta não encontrada nesta organização.');
  return users;
}

function validateScope(scope: PrivacyScope) {
  const userId = subjectId(scope);
  if ((scope.orgId && !uuid.test(scope.orgId)) || (userId && (!scope.orgId || !uuid.test(userId)))
    || (scope.studentId !== undefined && scope.userId !== undefined)) {
    throw new Error('Informe a organização e, se aplicável, um único seletor de aluno ou conta.');
  }
}

async function snapshot(client: PoolClient, storage: LocalStorage, scope: PrivacyScope) {
  const users = await targets(client, scope);
  const namespace = (await client.query<{ database: string; schema: string; time: Date }>(
    'SELECT current_database() AS database,current_schema() AS schema,now() AS time',
  )).rows[0];
  const files = await scanMailbox(storage, scope, subjectId(scope) ? users[0].email : undefined, Number(namespace.time));
  const parameters = filters(scope);
  const marketplaceMaterials = await marketplaceMaterialRetentionSnapshot(client, parameters);
  const ids = async (statement: string, values: unknown[] = parameters) =>
    (await client.query<{ id: string }>(statement, values)).rows.map(row => row.id);
  const media = await ids(`SELECT id FROM recordings WHERE media_removed_at IS NULL AND ${scopeSql}
    AND ($1::uuid IS NOT NULL OR created_at<=now()-interval '30 days')
    AND ($1::uuid IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM evaluation_requests WHERE recording_id=recordings.id AND ${activeRequest}
    )) ORDER BY id`);
  const reports = await ids(`SELECT request_id AS id FROM evaluation_results
    WHERE report_removed_at IS NULL AND ${scopeSql} AND ${reportAge} ORDER BY request_id`);
  const pending = scope.orgId ? (await client.query<{ id: string; org_id: string; student_id: string }>(
    `SELECT id,org_id,student_id FROM evaluation_requests WHERE ${scopeSql} AND ${activeRequest} ORDER BY id`, parameters,
  )).rows : [];
  const contexts = await ids(`SELECT id FROM evaluation_requests
    WHERE ${scopeSql} AND (${reportAge} OR id=ANY($3::uuid[])) AND context<>'{}'
      AND ($1::uuid IS NOT NULL OR NOT (${activeRequest}))
      AND NOT EXISTS (SELECT 1 FROM evaluation_results f WHERE f.request_id=evaluation_requests.id
        AND f.report_removed_at IS NULL AND NOT (f.request_id=ANY($3::uuid[])))
    ORDER BY id`, [...parameters, reports]);
  const metadata = await ids(`SELECT id FROM recordings WHERE ${scopeSql} AND ${reportAge}
    AND (media_removed_at IS NOT NULL OR id=ANY($3::uuid[]))
    AND (filename<>'midia-removida' OR objective<>'Conteúdo removido' OR probe<>'{}') ORDER BY id`, [...parameters, media]);
  const tokens = await ids(`SELECT id FROM auth_tokens WHERE ($1::uuid IS NOT NULL OR expires_at<=now()-interval '24 hours')
    AND ($1::uuid IS NULL OR org_id=$1) AND ($2::uuid IS NULL OR user_id=$2) ORDER BY id`);
  const sessions = scope.orgId
    ? await ids('SELECT id FROM sessions WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2) ORDER BY id') : [];
  const credentials = scope.orgId ? (await client.query<{ user_id: string; revision: number; changed_at: Date }>(
    `SELECT user_id,revision,changed_at FROM password_credentials
      WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2) ORDER BY user_id`, parameters,
  )).rows : [];
  const challenges = (await client.query<{
    id: string; secret_hash: string; attempts: number; expires_at: Date; consumed_at: Date | null; revoked_at: Date | null;
  }>(`SELECT id,secret_hash,attempts,expires_at,consumed_at,revoked_at FROM identity_challenges
    WHERE ($1::uuid IS NOT NULL OR expires_at<=now()-interval '24 hours')
      AND ($1::uuid IS NULL OR org_id=$1)
      AND ($2::uuid IS NULL OR user_id=$2 OR recipient=$3) ORDER BY id`,
  [...parameters, subjectId(scope) ? users[0].email : null])).rows;
  const applications = scope.orgId ? (await client.query<{ user_id: string; revision: number }>(
    `SELECT user_id,revision FROM mentor_applications
      WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2) AND status<>'suspended' ORDER BY user_id`, parameters,
  )).rows : [];
  const passwordCredentials = credentials.map(row => row.user_id);
  const identityChallenges = challenges.map(row => row.id);
  const mentorApplications = applications.map(row => row.user_id);
  const mentorAssetRows = (await client.query<{id:string;retired_at:Date|null;expires_at:Date|null}>(`
    SELECT id,retired_at,expires_at FROM mentor_assets a
    WHERE a.removed_at IS NULL AND ($1::uuid IS NULL OR a.org_id=$1) AND ($2::uuid IS NULL OR a.user_id=$2)
      AND ($1::uuid IS NOT NULL OR ${dueMentorAsset}) ORDER BY id`, parameters)).rows;
  const mentorProfiles = scope.orgId ? (await client.query<{user_id:string;revision:number;review_status:string}>(
    'SELECT user_id,revision,review_status FROM mentor_profiles WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2) ORDER BY user_id',
    parameters)).rows : [];
  const mentorProfileEvents = scope.orgId ? await ids(`SELECT id FROM mentor_profile_events
    WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2) ORDER BY id`) : [];
  const mentorAssetAccess = await ids(`SELECT id::text AS id FROM mentor_asset_access_events
    WHERE ($1::uuid IS NOT NULL OR occurred_at<=now()-interval '90 days')
      AND ($1::uuid IS NULL OR target_org_id=$1) AND ($2::uuid IS NULL OR target_user_id=$2)
    ORDER BY id`);
  const mentorAssets = mentorAssetRows.map(row => row.id);
  const offerRows = scope.orgId ? (await client.query<{id:string;revision:number;published_version:number|null}>(`
    SELECT id,revision,published_version FROM mentor_offers
    WHERE org_id=$1 AND ($2::uuid IS NULL OR mentor_id=$2) ORDER BY id`, parameters)).rows : [];
  const offerVersions = scope.orgId ? await ids(`SELECT offer_id::text||':'||version AS id FROM mentor_offer_versions
    WHERE org_id=$1 AND ($2::uuid IS NULL OR mentor_id=$2) ORDER BY offer_id,version`) : [];
  const mentorOffers = offerRows.map(row => row.id);
  const marketplace = await marketplaceRetentionSnapshot(client, parameters, mentorOffers);


  // Current goals/preferences are account profile data. Only explicit erasure removes them.
  const goals = scope.orgId ? (await client.query<{id:string;revision:number}>(
    'SELECT id,revision FROM practice_goals WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2) ORDER BY id',parameters,
  )).rows : [];
  const onboarding = scope.orgId ? (await client.query<{user_id:string;revision:number;current_goal_id:string|null}>(
    'SELECT user_id,revision,current_goal_id FROM client_onboarding WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2) ORDER BY user_id',parameters,
  )).rows : [];
  const goalLinks = scope.orgId ? (await client.query<{id:string;goal_id:string;goal_revision:number}>(
    'SELECT id,goal_id,goal_revision FROM recordings WHERE org_id=$1 AND goal_id=ANY($2::uuid[]) ORDER BY id',
    [scope.orgId,goals.map(row=>row.id)],
  )).rows : [];
  const practiceGoals=goals.map(row=>row.id),clientOnboarding=onboarding.map(row=>row.user_id),goalRecordings=goalLinks.map(row=>row.id);
  const routines=scope.orgId?(await client.query<{user_id:string;revision:number}>(
    'SELECT user_id,revision FROM practice_routines WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2) ORDER BY user_id',parameters)).rows:[];
  const tasks=scope.orgId?(await client.query<{id:string;revision:number}>(
    'SELECT id,revision FROM practice_tasks WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2) ORDER BY id',parameters)).rows:[];
  const taskEvents=scope.orgId?(await client.query<{task_id:string;revision:number}>(
    'SELECT task_id,revision FROM practice_task_events WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2) ORDER BY task_id,revision',parameters)).rows:[];
  const practiceLinks=scope.orgId?(await client.query<{id:string;previous_recording_id:string|null;practice_task_id:string|null;practice_task_revision:number|null}>(
    `SELECT id,previous_recording_id,practice_task_id,practice_task_revision FROM recordings WHERE ${scopeSql}
      AND (previous_recording_id IS NOT NULL OR practice_task_id IS NOT NULL) ORDER BY id`,parameters)).rows:[];
  const practiceRoutines=routines.map(row=>row.user_id),practiceTasks=tasks.map(row=>row.id),practiceTaskEvents=taskEvents.map(row=>`${row.task_id}:${row.revision}`),
    practiceRecordings=practiceLinks.map(row=>row.id);
  const access = await ids(`SELECT id::text AS id FROM sensitive_access_events a
    WHERE ($1::uuid IS NOT NULL OR occurred_at<=now()-interval '90 days') AND ($1::uuid IS NULL OR a.org_id=$1)
      AND ($2::uuid IS NULL OR a.actor_id=$2 OR (${subjectOfSensitiveEvent})=$2)
    ORDER BY id`);
  const mentoring = await ids(`SELECT id FROM mentoring_sessions WHERE ${scopeSql} AND ${reportAge}
    AND (guidance<>'Conteúdo removido' OR difficulties<>'[]' OR actions<>'[]') ORDER BY id`);
  const reviews = await ids(`SELECT id FROM human_reviews WHERE ${scopeSql} AND ${reportAge}
    AND (summary<>'Conteúdo removido' OR observations<>'[]') ORDER BY id`);
  const plans = await ids(`SELECT id FROM individual_plan_items WHERE ${scopeSql} AND ${reportAge}
    AND (title<>'Conteúdo removido' OR description<>'') ORDER BY id`);
  const history = await ids(`SELECT item_id::text||':'||revision AS id FROM individual_plan_history
    WHERE ${scopeSql} AND ${reportAge}
      AND (response<>'' OR snapshot->>'title' IS DISTINCT FROM 'Conteúdo removido' OR snapshot->>'description' IS DISTINCT FROM '')
    ORDER BY id`);
  const recordingUploads = scope.orgId
    ? await ids(`SELECT id FROM recording_uploads WHERE ${scopeSql} ORDER BY id`)
    : [];
  const selection = { media, reports, files, pending, contexts, metadata, tokens, sessions, access, mentoring, reviews, plans, history, recordingUploads,
    passwordCredentials, identityChallenges, mentorApplications, mentorAssets, mentorProfileEvents, mentorAssetAccess, mentorOffers, offerVersions,
    practiceGoals, clientOnboarding, goalRecordings,
    practiceRoutines,practiceTasks,practiceTaskEvents,practiceRecordings, marketplace, marketplaceMaterials };
  const fingerprint = createHash('sha256').update(JSON.stringify([
    namespace.database, namespace.schema, storage.root, scope.orgId, scope.studentId, scope.userId, users, selection,
    credentials, challenges, applications, mentorAssetRows, mentorProfiles, offerRows, goals, onboarding, goalLinks,routines,tasks,taskEvents,practiceLinks,
  ])).digest('hex');
  return {
    ...selection, userIds: users.map(user => user.id),
    preview: {
      fingerprint, accounts: users.length, marketplace: {
        ...marketplace.preview, materialOrders: marketplaceMaterials.materials.length,
        materialAccessEvents: marketplaceMaterials.access.length, materialReadLeases: marketplaceMaterials.leases.length,
      }, recordings: media.length, reports: reports.length, mailboxFiles: files.length,
      pendingRequests: pending.length, contexts: contexts.length, recordingMetadata: metadata.length,
      ...(recordingUploads.length ? { recordingUploads: recordingUploads.length } : {}),
      authTokens: tokens.length, sessions: sessions.length, accessEvents: access.length,
      passwordCredentials: passwordCredentials.length, identityChallenges: identityChallenges.length,
      mentorApplications: mentorApplications.length, mentorProfiles: mentorProfiles.length, mentorAssets: mentorAssets.length,
      mentorProfileEvents: mentorProfileEvents.length, mentorAssetAccessEvents: mentorAssetAccess.length,
      mentorOffers: mentorOffers.length, mentorOfferVersions: offerVersions.length,
      practiceGoals: practiceGoals.length, clientOnboarding: clientOnboarding.length, linkedGoalRecordings: goalRecordings.length,
      practiceRoutines:practiceRoutines.length,practiceTasks:practiceTasks.length,practiceTaskEvents:practiceTaskEvents.length,
      linkedPracticeRecordings:practiceRecordings.length,
      mentoringSessions: mentoring.length, humanReviews: reviews.length, planItems: plans.length, planHistory: history.length,
    },
  };
}

export async function privacyPlan(db: Database, storage: LocalStorage, scope: PrivacyScope) {
  validateScope(scope);
  return db.transaction(async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return (await snapshot(client, storage, scope)).preview;
  });
}

type PrivacyManifest = Awaited<ReturnType<typeof snapshot>>;
async function redactMentoring(client: PoolClient, manifest: PrivacyManifest) {
  await client.query("SELECT set_config('matraca.privacy_maintenance','on',true)");
  await client.query(`UPDATE mentoring_sessions SET guidance='Conteúdo removido', difficulties='[]', actions='[]'
    WHERE id=ANY($1::uuid[])`, [manifest.mentoring]);
  await client.query(`UPDATE human_reviews SET summary='Conteúdo removido', observations='[]'
    WHERE id=ANY($1::uuid[])`, [manifest.reviews]);
  await client.query(`UPDATE individual_plan_items SET title='Conteúdo removido',description=''
    WHERE id=ANY($1::uuid[])`, [manifest.plans]);
  await client.query(`UPDATE individual_plan_history SET response='',snapshot=snapshot||'{"title":"Conteúdo removido","description":""}'::jsonb
    WHERE (item_id::text||':'||revision)=ANY($1::text[])`, [manifest.history]);
}

async function freezeScope(client: PoolClient, scope: PrivacyScope, userIds: string[]) {
  if (!subjectId(scope)) await client.query(`UPDATE orgs SET status='suspended',
    privacy_erasure_started_at=COALESCE(privacy_erasure_started_at,now()) WHERE id=$1`, [scope.orgId]);
  await client.query(`UPDATE users SET status='suspended',archived_at=COALESCE(archived_at,now()),
    privacy_erasure_started_at=COALESCE(privacy_erasure_started_at,now()) WHERE id=ANY($1::uuid[])`, [userIds]);
}

async function retireMedia(db: Database, media: string[], storage: LocalStorage) {
  let removed = 0;
  for (let offset = 0; offset < media.length; offset += 100) {
    const entries = await db.transaction(async client => {
      const batch = await client.query<{ id: string }>(`SELECT id FROM recordings WHERE id=ANY($1::uuid[])
        AND media_removed_at IS NULL ORDER BY id FOR UPDATE`, [media.slice(offset, offset + 100)]);
      // Recheck after the lock. A submission may have finished reserving this media meanwhile.
      const retired = (await client.query<{ id: string; object_key: string }>(`UPDATE recordings m
        SET media_retired_at=COALESCE(media_retired_at,now()) WHERE id=ANY($1::uuid[])
        AND NOT EXISTS(SELECT 1 FROM evaluation_requests WHERE recording_id=m.id AND ${activeRequest})
        RETURNING id,object_key`, [batch.rows.map(row => row.id)])).rows;
      await cancelMarketplaceMaterialReaders(client, retired.map(entry => entry.id), []);
      return retired;
    });
    await waitForMarketplaceMaterialReaders(db, entries.map(entry => entry.id), []);
    for (const { id, object_key } of entries) {
      await storage.removeUploadObject(object_key);
      await db.query('UPDATE recordings SET media_removed_at=now() WHERE id=$1 AND media_removed_at IS NULL', [id]);
      removed++;
    }
  }
  return removed;
}

async function applyManifest(db: Database, storage: LocalStorage, scope: PrivacyScope, confirmed: string) {
  const manifest = await db.transaction(async client => {
    if (scope.orgId) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))', [scope.orgId]);
      if (!subjectId(scope)) await client.query('SELECT id FROM orgs WHERE id=$1 FOR UPDATE', [scope.orgId]);
      await client.query(`SELECT id FROM users WHERE ${userScopeSql} ORDER BY id FOR UPDATE`, filters(scope));
    }
    const plan = await snapshot(client, storage, scope);
    if (plan.preview.fingerprint !== confirmed) throw new Error('A seleção mudou. Emita uma nova simulação antes de aplicar.');
    if (scope.orgId) {
      await freezeScope(client, scope, plan.userIds);
      await cancelMarketplaceMaterialReaders(client, [], plan.marketplaceMaterials.materials.map(row => row.id));
    } else await flagMarketplaceReviewsWithExpiredMedia(client, plan.media);
    return plan;
  });
  if (scope.orgId) {
    await waitForMarketplaceMaterialReaders(db, [], manifest.marketplaceMaterials.materials.map(row => row.id));
    await eraseRecordingUploads(db, storage, manifest.recordingUploads);
  }
  for (const item of manifest.pending) await db.transaction(client => cancelEvaluationInTransaction(client,
    { requestId: item.id, orgId: item.org_id, studentId: item.student_id }, 'Retenção da gravação'));
  const recordingsRemoved = await retireMedia(db, manifest.media, storage);
  const mentorAssetsRemoved = await retireMentorAssets(db, storage, manifest.mentorAssets, !!scope.orgId);
  for (const path of manifest.files) {
    await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }
  await db.transaction(async client => {
    if (scope.orgId) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))', [scope.orgId]);
    await client.query(`UPDATE evaluation_results SET report='{}',report_removed_at=now()
      WHERE request_id=ANY($1::uuid[]) AND report_removed_at IS NULL`, [manifest.reports]);
    await client.query(`UPDATE evaluation_requests SET context='{}'
      WHERE id=ANY($1::uuid[]) AND NOT (${activeRequest})
        AND NOT EXISTS(SELECT 1 FROM evaluation_results f
          WHERE f.request_id=evaluation_requests.id AND f.report_removed_at IS NULL)`, [manifest.contexts]);
    await client.query('DELETE FROM auth_tokens WHERE id=ANY($1::uuid[])', [manifest.tokens]);
    // A challenge renewed after a routine retention snapshot must remain usable.
    await client.query(`DELETE FROM identity_challenges WHERE id=ANY($1::uuid[])
      AND ($2::boolean OR expires_at<=clock_timestamp()-interval '24 hours')`, [manifest.identityChallenges, !!scope.orgId]);
    await client.query('DELETE FROM sensitive_access_events WHERE id=ANY($1::bigint[])', [manifest.access]);
    await client.query('DELETE FROM mentor_asset_access_events WHERE id=ANY($1::bigint[])', [manifest.mentorAssetAccess]);
    await redactMentoring(client, manifest);
    await eraseMarketplaceRetention(client, manifest.marketplace, filters(scope), storage.root);
    await eraseMarketplaceMaterialRetention(client, manifest.marketplaceMaterials);
    await client.query(`UPDATE recordings SET filename='midia-removida',objective='Conteúdo removido',probe='{}'
      WHERE id=ANY($1::uuid[]) AND media_removed_at IS NOT NULL`, [manifest.metadata]);
    if (scope.orgId) {
      const account = filters(scope);
      // The published-version reference is deferred. Remove both sides in this maintenance transaction.
      await client.query('DELETE FROM mentor_offer_versions WHERE org_id=$1 AND offer_id=ANY($2::uuid[])',
        [scope.orgId, manifest.mentorOffers]);
      await client.query('DELETE FROM mentor_offers WHERE org_id=$1 AND id=ANY($2::uuid[])', [scope.orgId, manifest.mentorOffers]);
      await client.query('DELETE FROM mentor_profile_proofs WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2)', account);
      await client.query('DELETE FROM mentor_profiles WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2)', account);
      await client.query('DELETE FROM mentor_profile_events WHERE id=ANY($1::uuid[])', [manifest.mentorProfileEvents]);
      await client.query('DELETE FROM mentor_assets WHERE org_id=$1 AND ($2::uuid IS NULL OR user_id=$2)', account);
      await client.query(`UPDATE recordings SET previous_recording_id=NULL,practice_task_id=NULL,practice_task_revision=NULL
        WHERE org_id=$1 AND id=ANY($2::uuid[])`,[scope.orgId,manifest.practiceRecordings]);
      await client.query(`DELETE FROM practice_task_events WHERE org_id=$1 AND (task_id::text||':'||revision)=ANY($2::text[])`,
        [scope.orgId,manifest.practiceTaskEvents]);
      await client.query('DELETE FROM practice_tasks WHERE org_id=$1 AND id=ANY($2::uuid[])',[scope.orgId,manifest.practiceTasks]);
      await client.query('DELETE FROM practice_routines WHERE org_id=$1 AND user_id=ANY($2::uuid[])',[scope.orgId,manifest.practiceRoutines]);
      await client.query(`UPDATE recordings SET goal_id=NULL,goal_revision=NULL
        WHERE org_id=$1 AND id=ANY($2::uuid[]) AND goal_id=ANY($3::uuid[])`,
      [scope.orgId,manifest.goalRecordings,manifest.practiceGoals]);
      await client.query('DELETE FROM client_onboarding WHERE org_id=$1 AND user_id=ANY($2::uuid[])',
        [scope.orgId,manifest.clientOnboarding]);
      await client.query('DELETE FROM practice_goals WHERE org_id=$1 AND id=ANY($2::uuid[])',[scope.orgId,manifest.practiceGoals]);
      await client.query('DELETE FROM password_credentials WHERE org_id=$1 AND user_id=ANY($2::uuid[])',
        [scope.orgId, manifest.passwordCredentials]);
      await client.query(`UPDATE mentor_applications SET status='suspended',revision=revision+1,updated_at=clock_timestamp()
        WHERE org_id=$1 AND user_id=ANY($2::uuid[]) AND status<>'suspended'`, [scope.orgId, manifest.mentorApplications]);
      await client.query('DELETE FROM sessions WHERE id=ANY($1::uuid[])', [manifest.sessions]);
      await client.query(`UPDATE users SET email='erased-'||gen_random_uuid()||'@local.invalid',name='Conta removida',
        profile='{}',privacy_erased_at=now() WHERE id=ANY($1::uuid[]) AND privacy_erased_at IS NULL`, [manifest.userIds]);
    }
  });
  return { recordingsRemoved, ...(mentorAssetsRemoved ? { mentorAssetsRemoved } : {}) };
}

export async function applyPrivacy(db: Database, storage: LocalStorage, scope: PrivacyScope, confirmed: string) {
  validateScope(scope);
  if (!/^[a-f0-9]{64}$/u.test(confirmed)) throw new Error('Informe o hash exibido pela simulação.');
  const guard = await db.pool.connect();
  try {
    const administrator = await guard.query<{ owner: boolean }>(`SELECT current_user=pg_get_userbyid(relowner) AS owner
      FROM pg_class WHERE oid=to_regclass('mentoring_sessions')`);
    if (!administrator.rows[0]?.owner) throw new Error('A retenção exige o papel de migração deste ambiente.');
    const locked = await guard.query<{ acquired: boolean }>(`SELECT pg_try_advisory_lock(
      hashtextextended(current_schema()||':privacy-retention',27)) AS acquired`);
    if (!locked.rows[0].acquired) throw new Error('Já existe uma execução de retenção neste ambiente.');
    return await applyManifest(db, storage, scope, confirmed);
  } finally { guard.release(true); }
}
