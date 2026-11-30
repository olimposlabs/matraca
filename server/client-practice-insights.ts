import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { AuthIdentity } from './auth.js';
import type { EducationQuery } from './permissions.js';
import { PracticeGoalError, readClientJourney, readPracticeGoal, withClientJourney } from './practice-goals.js';
import { readNextPracticeTask, readPracticeRoutine, type PracticeRoutine } from './personal-practice.js';
import { recordSensitiveAccess } from './sensitive-access.js';

export type PracticeModality = 'audio_only' | 'video_only' | 'audio_video';
export type PracticeProvider = 'mock' | 'openai';
export type PracticePurpose = 'free' | 'diagnostic';
export type PracticeAudience = 'one_on_one' | 'executive' | 'audience';
export interface PracticeEvolutionAttempt {
  id: string; recordingId: string; evaluationId: string | null;
  goalId: string | null; goalRevision: number | null;
  createdAt: string; recordingCreatedAt: string; completedAt: string | null;
  modality: PracticeModality; provider: PracticeProvider | null; purpose: PracticePurpose;
  audienceScenario: PracticeAudience; objective: string | null; durationMicroseconds: number;
  mediaAvailable: boolean; status: 'saved' | 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled';
  reportState: 'none' | 'available' | 'removed';
  rubricVersion: string | null; overallLevel: number | null;
  scores: { criterionId: string; title: string; level: number | null }[];
  comparisonGroupId: string | null;
}
export interface PracticeComparisonGroup {
  id: string; attemptIds: string[]; distinctRecordings: number;
  goalId: string | null; goalRevision: number | null; modality: PracticeModality;
  provider: PracticeProvider; rubricVersion: string; purpose: PracticePurpose;
  audienceScenario: PracticeAudience; objective: string;
}
export interface ClientPracticeEvolution {
  attempts: PracticeEvolutionAttempt[]; comparisonGroups: PracticeComparisonGroup[];
  page: number; pageSize: number; hasMore: boolean; comparisonScope: 'current_page';
}
export interface PracticeRoutineView {
  revision: number; status: 'not_started' | 'active' | 'paused';
  sessionsPerWeek: number | null; minutesPerSession: number | null;
  createdAt: string | null; updatedAt: string | null;
}
export type PracticeNextAction =
  | { kind: 'resume_routine'; reason: 'routine_paused' }
  | { kind: 'practice_task'; reason: 'pending_task'; taskId: string; taskRevision: number; title: string; goalId: string | null }
  | { kind: 'practice_goal'; reason: 'current_goal'; goalId: string; goalRevision: number; objective: string }
  | { kind: 'free_practice'; reason: 'no_pending_task_or_goal' };
export interface WeeklyPracticeReview {
  timeZone: 'America/Sao_Paulo'; startsOn: string; endsOnExclusive: string;
  startsAt: string; endsAt: string; routine: PracticeRoutineView;
  recordings: { total: number; audio: number; video: number };
  evaluations: { provider: PracticeProvider; completed: number }[];
  completedTasks: { source: 'self'; count: number };
  nextAction: PracticeNextAction;
}

const evolutionQuery = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  goalId: z.uuid().optional(),
}).strict();
const audience = z.enum(['one_on_one', 'executive', 'audience']);
const purpose = z.enum(['free', 'diagnostic']);
const criterion = z.object({
  id: z.string().min(1).max(100), title: z.string().min(1).max(300),
  modality: z.enum(['audio', 'visual', 'both']),
});
// Only the fields needed for compatibility are read. No report prose, learner profile or recent results.
const comparisonContext = z.object({
  objective: z.string().min(1).max(2000), rubricVersion: z.string().min(1).max(300),
  purpose, audienceScenario: audience,
  recording: z.object({ id: z.uuid(), hasAudio: z.boolean(), hasVideo: z.boolean() }),
  criteria: z.array(criterion).min(1).max(40),
});
const comparisonReport = z.object({
  provider: z.enum(['mock', 'openai']), rubricVersion: z.string().min(1).max(300),
  overallLevel: z.number().min(1).max(4).nullable(),
  observations: z.array(z.object({
    criterionId: z.string().min(1).max(100), level: z.number().int().min(1).max(4).nullable(),
  })).min(1).max(40),
});
type AttemptRow = {
  id: string; recordingId: string; evaluationId: string | null; goalId: string | null; goalRevision: number | null;
  createdAt: Date; recordingCreatedAt: Date; completedAt: Date | null;
  provider: PracticeProvider | null; purpose: PracticePurpose; audienceScenario: PracticeAudience;
  objective: string; durationMicroseconds: number; hasAudio: boolean; hasVideo: boolean; mediaAvailable: boolean;
  status: PracticeEvolutionAttempt['status']; reportState: PracticeEvolutionAttempt['reportState'];
  context: unknown; report: unknown;
};
const iso = (date: Date | null) => date?.toISOString() ?? null;

function classify(row: AttemptRow) {
  if (row.reportState !== 'available' || row.status !== 'completed' || !row.provider) return null;
  const context = comparisonContext.safeParse(row.context), report = comparisonReport.safeParse(row.report);
  if (!context.success || !report.success) return null;
  const c = context.data, r = report.data;
  if (c.recording.id !== row.recordingId || c.recording.hasAudio !== row.hasAudio || c.recording.hasVideo !== row.hasVideo
    || c.purpose !== row.purpose || c.audienceScenario !== row.audienceScenario
    || c.rubricVersion !== r.rubricVersion || r.provider !== row.provider) return null;
  const criteria = new Map(c.criteria.map(item => [item.id, item]));
  if (criteria.size !== c.criteria.length || r.observations.length !== criteria.size) return null;
  const seen = new Set<string>();
  for (const observation of r.observations) {
    const item = criteria.get(observation.criterionId);
    if (!item || seen.has(item.id)) return null;
    seen.add(item.id);
    if ((item.modality === 'visual' && !row.hasVideo || item.modality === 'audio' && !row.hasAudio)
      && observation.level !== null) return null;
  }
  return { objective: c.objective, rubricVersion: r.rubricVersion, overallLevel: r.overallLevel,
    scores: r.observations.map(item => ({ ...item, title: criteria.get(item.criterionId)!.title })) };
}

export async function readPracticeEvolution(
  client: PoolClient, actor: AuthIdentity, input: z.infer<typeof evolutionQuery>,
): Promise<ClientPracticeEvolution> {
  if (input.goalId) await readPracticeGoal(client, actor, input.goalId);
  // Fetch a bounded page of IDs first; report/context projections are read only for that page.
  const rows = (await client.query<AttemptRow>(`
    WITH candidates AS MATERIALIZED (
      SELECT m.id AS recording_id,r.id AS evaluation_id,COALESCE(r.created_at,m.created_at) AS occurred_at
      FROM recordings m LEFT JOIN evaluation_requests r
        ON r.recording_id=m.id AND r.org_id=m.org_id AND r.student_id=m.student_id
      WHERE m.org_id=$1 AND m.student_id=$2 AND m.purpose IN ('free','diagnostic')
        AND ($3::uuid IS NULL OR m.goal_id=$3)
      ORDER BY COALESCE(r.created_at,m.created_at) DESC,m.id DESC,r.id DESC NULLS LAST LIMIT $4 OFFSET $5
    )
    SELECT COALESCE(c.evaluation_id,c.recording_id) AS id,c.recording_id AS "recordingId",c.evaluation_id AS "evaluationId",
      m.goal_id AS "goalId",m.goal_revision AS "goalRevision",c.occurred_at AS "createdAt",
      m.created_at AS "recordingCreatedAt",r.completed_at AS "completedAt",r.provider,m.purpose,
      m.scenario AS "audienceScenario",m.objective,m.duration_us::double precision AS "durationMicroseconds",
      m.has_audio AS "hasAudio",m.has_video AS "hasVideo",(m.media_retired_at IS NULL) AS "mediaAvailable",
      COALESCE(r.status,'saved') AS status,
      CASE WHEN e.report_removed_at IS NOT NULL THEN 'removed' WHEN e.request_id IS NOT NULL THEN 'available' ELSE 'none' END AS "reportState",
      CASE WHEN e.report_removed_at IS NULL AND r.status='completed' THEN jsonb_build_object(
        'objective',r.context->'objective','rubricVersion',r.context->'rubricVersion','purpose',r.context->'purpose',
        'audienceScenario',r.context->'audienceScenario','recording',r.context->'recording','criteria',r.context->'criteria') END AS context,
      CASE WHEN e.report_removed_at IS NULL AND r.status='completed' THEN jsonb_build_object(
        'provider',e.report->'provider','rubricVersion',e.report->'rubricVersion','overallLevel',e.report->'overallLevel',
        'observations',e.report->'observations') END AS report
    FROM candidates c JOIN recordings m ON m.id=c.recording_id AND m.org_id=$1 AND m.student_id=$2
    LEFT JOIN evaluation_requests r ON r.id=c.evaluation_id AND r.org_id=m.org_id AND r.student_id=m.student_id
    LEFT JOIN evaluation_results e ON e.request_id=r.id AND e.org_id=r.org_id AND e.student_id=r.student_id
    ORDER BY c.occurred_at DESC,m.id DESC,r.id DESC NULLS LAST`,
  [actor.org.id, actor.user.id, input.goalId ?? null, input.pageSize + 1, (input.page - 1) * input.pageSize])).rows;
  const groups = new Map<string, PracticeComparisonGroup>();
  const groupRecordings = new Map<string, Set<string>>();
  const attempts = rows.slice(0, input.pageSize).map(row => {
    const classification = classify(row);
    const item: PracticeEvolutionAttempt = {
      id: row.id, recordingId: row.recordingId, evaluationId: row.evaluationId,
      goalId: row.goalId, goalRevision: row.goalRevision, createdAt: row.createdAt.toISOString(),
      recordingCreatedAt: row.recordingCreatedAt.toISOString(), completedAt: iso(row.completedAt),
      modality: row.hasVideo ? row.hasAudio ? 'audio_video' : 'video_only' : 'audio_only', provider: row.provider, purpose: row.purpose,
      audienceScenario: row.audienceScenario,
      objective: row.reportState === 'removed' ? null : classification?.objective ?? (row.objective === 'Conteúdo removido' ? null : row.objective),
      durationMicroseconds: row.durationMicroseconds, mediaAvailable: row.mediaAvailable,
      status: row.status, reportState: row.reportState, rubricVersion: classification?.rubricVersion ?? null,
      overallLevel: classification?.overallLevel ?? null, scores: classification?.scores ?? [], comparisonGroupId: null,
    };
    if (classification && item.evaluationId && item.provider) {
      const objective = classification.objective.normalize('NFC');
      // This digest lives only for this response. The public group ID is an existing evaluation UUID.
      const key = createHash('sha256').update(JSON.stringify([item.goalId, item.goalRevision,
        item.modality, item.provider, classification.rubricVersion, item.purpose, item.audienceScenario, objective])).digest('hex');
      let group = groups.get(key);
      if (!group) {
        group = { id: item.evaluationId, attemptIds: [], distinctRecordings: 0,
          goalId: item.goalId, goalRevision: item.goalRevision, modality: item.modality, provider: item.provider,
          rubricVersion: classification.rubricVersion, purpose: item.purpose, audienceScenario: item.audienceScenario, objective };
        groups.set(key, group);
        groupRecordings.set(key, new Set());
      }
      // Rows are newest first: a re-evaluation is history, not another recorded practice.
      const recordings = groupRecordings.get(key)!;
      if (!recordings.has(item.recordingId)) {
        group.attemptIds.push(item.id);
        recordings.add(item.recordingId);
      }
      item.comparisonGroupId = group.id;
    }
    return item;
  });
  for (const group of groups.values()) group.distinctRecordings = group.attemptIds.length;
  return { attempts, comparisonGroups: [...groups.values()], page: input.page, pageSize: input.pageSize,
    hasMore: rows.length > input.pageSize, comparisonScope: 'current_page' };
}

export async function readPracticeNextAction(
  query: EducationQuery, actor: AuthIdentity,
  known: { routine?: PracticeRoutine; goal?: { id: string; revision: number; objective: string | null } | null } = {},
): Promise<PracticeNextAction> {
  const routine = known.routine ?? await readPracticeRoutine(query, actor);
  if (routine.status === 'paused') return { kind: 'resume_routine', reason: 'routine_paused' };
  const task = await readNextPracticeTask(query, actor);
  if (task) return { kind: 'practice_task', reason: 'pending_task', taskId: task.id,
    taskRevision: task.revision, title: task.title, goalId: task.goalId };
  const goal = known.goal === undefined ? (await readClientJourney(query, actor)).goal : known.goal;
  if (goal?.objective) return { kind: 'practice_goal', reason: 'current_goal',
    goalId: goal.id, goalRevision: goal.revision, objective: goal.objective };
  return { kind: 'free_practice', reason: 'no_pending_task_or_goal' };
}

/** Reference is a trusted test seam, never a query parameter or a client clock. */
export async function readWeeklyPracticeReview(
  client: PoolClient, actor: AuthIdentity, reference?: Date,
): Promise<WeeklyPracticeReview> {
  const window = (await client.query<{
    startsOn: string; endsOnExclusive: string; startsAt: Date; endsAt: Date;
  }>(`WITH reference AS MATERIALIZED (SELECT COALESCE($1::timestamptz,clock_timestamp()) AS instant),
      week AS (SELECT date_trunc('week',instant AT TIME ZONE 'America/Sao_Paulo') AS local_start FROM reference)
    SELECT local_start::date::text AS "startsOn",(local_start+interval '7 days')::date::text AS "endsOnExclusive",
      local_start AT TIME ZONE 'America/Sao_Paulo' AS "startsAt",
      (local_start+interval '7 days') AT TIME ZONE 'America/Sao_Paulo' AS "endsAt" FROM week`, [reference ?? null])).rows[0];
  const values = [actor.org.id, actor.user.id, window.startsAt, window.endsAt];
  const recordings = (await client.query<WeeklyPracticeReview['recordings']>(
    `SELECT count(*)::int AS total,count(*) FILTER(WHERE NOT has_video)::int AS audio,
      count(*) FILTER(WHERE has_video)::int AS video FROM recordings
     WHERE org_id=$1 AND student_id=$2 AND purpose IN ('free','diagnostic') AND created_at>=$3 AND created_at<$4`, values)).rows[0];
  const results = (await client.query<{ provider: PracticeProvider; completed: number }>(
    `SELECT r.provider,count(*)::int AS completed FROM evaluation_requests r
     JOIN recordings m ON m.id=r.recording_id AND m.org_id=r.org_id AND m.student_id=r.student_id
     WHERE r.org_id=$1 AND r.student_id=$2 AND m.purpose IN ('free','diagnostic')
       AND r.status='completed' AND r.completed_at>=$3 AND r.completed_at<$4 GROUP BY r.provider`, values)).rows;
  const completed = (await client.query<{ count: number }>(
    `SELECT count(DISTINCT task_id)::int AS count FROM practice_task_events
     WHERE org_id=$1 AND user_id=$2 AND occurred_at>=$3 AND occurred_at<$4
       AND status='completed' AND previous_status IS DISTINCT FROM 'completed' AND 'status'=ANY(changed_fields)`, values)).rows[0].count;
  const routine = await readPracticeRoutine(client, actor);
  return {
    timeZone: 'America/Sao_Paulo', startsOn: window.startsOn, endsOnExclusive: window.endsOnExclusive,
    startsAt: window.startsAt.toISOString(), endsAt: window.endsAt.toISOString(),
    routine: { ...routine, createdAt: iso(routine.createdAt), updatedAt: iso(routine.updatedAt) }, recordings,
    evaluations: (['mock', 'openai'] as const).map(provider => ({ provider, completed: results.find(item => item.provider === provider)?.completed ?? 0 })),
    completedTasks: { source: 'self', count: completed }, nextAction: await readPracticeNextAction(client, actor, { routine }),
  };
}

async function auditedRead<T>(request: FastifyRequest, read: (client: PoolClient, actor: AuthIdentity) => Promise<T>) {
  let actor: AuthIdentity | undefined;
  try {
    const result = await withClientJourney(request, false, (client, current) => { actor = current; return read(client, current); });
    await recordSensitiveAccess(request.server.db, actor!, 'evaluation_history', actor!.user.id, 'allowed');
    return result;
  } catch (error) {
    if (actor && error instanceof Error && 'statusCode' in error && (error.statusCode === 403 || error.statusCode === 404)) {
      await recordSensitiveAccess(request.server.db, actor, 'evaluation_history', error.statusCode === 404 ? null : actor.user.id,
        'denied', error.statusCode === 404 ? 'not_found' : 'scope_denied');
    }
    throw error;
  }
}

export async function registerClientPracticeInsights(app: FastifyInstance) {
  app.get('/api/me/evolution', request => {
    const parsed = evolutionQuery.safeParse(request.query);
    if (!parsed.success) throw new PracticeGoalError(400, 'Confira os filtros da sua evolução.');
    return auditedRead(request, (client, actor) => readPracticeEvolution(client, actor, parsed.data));
  });
  app.get('/api/me/weekly-review', request => {
    if (!z.object({}).strict().safeParse(request.query).success) throw new PracticeGoalError(400, 'A revisão usa a semana atual de São Paulo.');
    return auditedRead(request, readWeeklyPracticeReview);
  });
}
