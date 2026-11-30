import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readWeeklyPracticeReview, type WeeklyPracticeReview } from '../server/client-practice-insights.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { createPracticeInsightsFixture } from './client-practice-insights-fixture.js';

describe('AV05 revisão semanal e próxima prática', () => {
  let f: Awaited<ReturnType<typeof createPracticeInsightsFixture>>;
  beforeAll(async () => { f = await createPracticeInsightsFixture(); });
  afterAll(async () => { await f?.close(); });
  async function weekly(user: JourneyActor, at: string) {
    const actor = await f.identity(user);
    return f.db.transaction(client => readWeeklyPracticeReview(client, actor, new Date(at)));
  }
  async function task(user: JourneyActor, title: string, dueOn?: string) {
    const response = await f.call(user, '/api/me/practice-tasks', 'POST', { clientKey: randomUUID(), title, dueOn });
    expect(response.statusCode, response.body).toBe(201);
    return response.json().task as { id: string; revision: number };
  }
  async function event(user: JourneyActor, taskId: string, revision: number, at: string,
    previousStatus: string, status: string, changedFields = ['status']) {
    await f.db.query(`INSERT INTO practice_task_events(task_id,org_id,user_id,revision,client_key,fingerprint,
      changed_fields,previous_status,status,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [taskId, user.orgId, user.userId, revision, randomUUID(), '0'.repeat(64), changedFields, previousStatus, status, at]);
  }

  it('usa segunda-feira de São Paulo e fim exclusivo, com gravações distintas e fornecedores separados', async () => {
    const user = await f.actor();
    const before = await f.attempt(user, { createdAt: '2026-11-30T02:59:59.999Z', completedAt: '2026-11-30T03:00:00Z' });
    await f.attempt(user, { createdAt: '2026-11-30T03:00:00Z', completedAt: '2026-11-30T02:59:59.999Z' });
    await f.attempt(user, { video: true, provider: 'openai', createdAt: '2026-12-07T02:59:59.999Z', completedAt: '2026-12-07T02:59:59.999Z' });
    await f.attempt(user, { createdAt: '2026-12-07T03:00:00Z', completedAt: '2026-12-07T03:00:00Z' });
    await f.evaluation(user, before.recordingId); // Queued work is not a completed evaluation.
    const school = await f.attempt(user, { createdAt: '2026-12-01T12:00:00Z', completedAt: '2026-12-01T12:00:00Z' });
    const course = randomUUID(), version = randomUUID(), enrollment = randomUUID();
    await f.db.query("INSERT INTO courses(id,org_id,title,status,draft) VALUES($1,$2,'Curso sintético','published','{}')", [course, user.orgId]);
    await f.db.query("INSERT INTO course_versions(id,org_id,course_id,version,document) VALUES($1,$2,$3,1,'{}')", [version, user.orgId, course]);
    await f.db.query(`INSERT INTO course_enrollments(id,org_id,course_id,version_id,student_id,status,source,source_ref)
      VALUES($1,$2,$3,$4,$5,'active','demo','synthetic')`, [enrollment, user.orgId, course, version, user.userId]);
    await f.db.query("UPDATE recordings SET purpose='course',enrollment_id=$2,version_id=$3,unit_id='synthetic' WHERE id=$1", [school.recordingId, enrollment, version]);
    const review = await weekly(user, '2026-12-07T02:59:59.999Z');
    expect(review).toMatchObject({ timeZone: 'America/Sao_Paulo', startsOn: '2026-11-30', endsOnExclusive: '2026-12-07',
      startsAt: '2026-11-30T03:00:00.000Z', endsAt: '2026-12-07T03:00:00.000Z', recordings: { total: 2, audio: 1, video: 1 },
      evaluations: [{ provider: 'mock', completed: 1 }, { provider: 'openai', completed: 1 }], completedTasks: { source: 'self', count: 0 } });
    expect((await weekly(user, '2026-12-07T03:00:00Z')).startsOn).toBe('2026-12-07');
  });

  it('conclusões declaradas contam uma vez por tarefa, preservando reabertura e sem contar edição ou outra semana', async () => {
    const user = await f.actor(), repeated = await task(user, 'Ensaiar abertura'), edit = await task(user, 'Editar reflexão'), outside = await task(user, 'Outra semana');
    await event(user, repeated.id, 2, '2026-11-30T03:00:00Z', 'planned', 'completed');
    await event(user, repeated.id, 3, '2026-12-01T12:00:00Z', 'completed', 'planned');
    await event(user, repeated.id, 4, '2026-12-02T12:00:00Z', 'planned', 'completed');
    await event(user, repeated.id, 5, '2026-12-03T12:00:00Z', 'completed', 'planned');
    await event(user, edit.id, 2, '2026-11-29T12:00:00Z', 'planned', 'completed');
    await event(user, edit.id, 3, '2026-12-03T12:00:00Z', 'completed', 'completed', ['selfReflection']);
    await event(user, edit.id, 4, '2026-12-04T12:00:00Z', 'completed', 'completed', ['unchanged']);
    await event(user, outside.id, 2, '2026-12-07T03:00:00Z', 'planned', 'completed');
    const review = await weekly(user, '2026-12-04T12:00:00Z');
    expect(review.completedTasks).toEqual({ source: 'self', count: 1 });
    expect(review.recordings.total).toBe(0);
    expect(review.evaluations.every(item => item.completed === 0)).toBe(true);
    expect((await f.db.query('SELECT status FROM practice_tasks WHERE id=$1', [repeated.id])).rows[0].status).toBe('planned');
  });

  it('Hoje e revisão compartilham prioridade: pausa, tarefa pendente, meta atual e prática livre', async () => {
    const user = await f.actor();
    const assertNext = async (expected: object) => {
      const review = await f.call(user, '/api/me/weekly-review'), today = await f.call(user, '/api/me/today');
      expect(review.statusCode, review.body).toBe(200); expect(today.statusCode, today.body).toBe(200);
      expect(review.json().nextAction).toMatchObject(expected);
      expect(today.json().today.nextAction).toEqual(review.json().nextAction);
    };
    await assertNext({ kind: 'free_practice' });
    const goal = (await f.goal(user)).goal;
    await assertNext({ kind: 'practice_goal', goalId: goal.id, goalRevision: 1 });
    const undated = await task(user, 'Sem prazo'), later = await task(user, 'Prazo posterior', '2027-01-02'), earlier = await task(user, 'Prazo anterior', '2027-01-01');
    await assertNext({ kind: 'practice_task', taskId: earlier.id, taskRevision: 1 });
    expect((await f.call(user, '/api/me/routine', 'PUT', { expectedRevision: 0, sessionsPerWeek: 3, minutesPerSession: 15, status: 'paused' })).statusCode).toBe(200);
    await assertNext({ kind: 'resume_routine', reason: 'routine_paused' });
    expect((await f.call(user, '/api/me/routine', 'PUT', { expectedRevision: 1, status: 'active' })).statusCode).toBe(200);
    for (const [item, status] of [[earlier, 'completed'], [later, 'cancelled'], [undated, 'completed']] as const) {
      expect((await f.call(user, `/api/me/practice-tasks/${item.id}`, 'PATCH', { clientKey: randomUUID(), expectedRevision: 1, status })).statusCode).toBe(200);
    }
    await assertNext({ kind: 'practice_goal', goalId: goal.id });
    expect((await f.call(user, '/api/me/weekly-review')).json().completedTasks).toEqual({ source: 'self', count: 2 });
  });

  it('não retorna tarefas alheias, não aceita relógio do cliente e não cria rotina ou dados de prática na leitura', async () => {
    const owner = await f.actor(); await task(owner, 'PRIVATE_OTHER_TASK'); await f.attempt(owner);
    const peer = await f.seedUser({ org: owner }), user = { ...peer, cookie: await f.seedSession(peer) };
    const response = await f.call(user, '/api/me/weekly-review');
    expect(response.statusCode).toBe(200);
    expect(response.json<WeeklyPracticeReview>()).toMatchObject({ routine: { revision: 0, status: 'not_started' },
      recordings: { total: 0 }, completedTasks: { source: 'self', count: 0 }, nextAction: { kind: 'free_practice' } });
    expect(response.body).not.toContain('PRIVATE_OTHER_TASK');
    for (const query of ['reference=2026-01-01', 'timeZone=UTC', `studentId=${owner.userId}`])
      expect((await f.call(user, `/api/me/weekly-review?${query}`)).statusCode).toBe(400);
    for (const table of ['practice_routines', 'practice_tasks', 'wallets'])
      expect((await f.db.query(`SELECT 1 FROM ${table} WHERE org_id=$1 AND user_id=$2`, [user.orgId, user.userId])).rowCount).toBe(0);
    for (const [kind, roles] of [['matraca', ['mentor']], ['partner', ['student']], ['backoffice', ['operator']]] as const)
      expect((await f.call(await f.actor(kind, [...roles]), '/api/me/weekly-review')).statusCode).toBe(403);
  });

  it.each(['/api/me/evolution', '/api/me/weekly-review'])('leitura %s aguardando lock revalida remoção do perfil cliente', async route => {
    const user = await f.actor(), blocker = await f.db.pool.connect();
    let pending: ReturnType<typeof f.call> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))', [user.orgId]);
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending = f.call(user, route); pending.then(() => undefined);
      let queued = false;
      for (let attempt = 0; attempt < 100 && !queued; attempt++) {
        queued = (await f.db.query<{ queued: boolean }>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE $1=ANY(pg_blocking_pids(pid))) AS queued`, [pid])).rows[0].queued;
        if (!queued) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(queued).toBe(true);
      await blocker.query("UPDATE users SET roles=ARRAY['mentor'] WHERE id=$1", [user.userId]);
      await blocker.query('COMMIT');
      expect((await pending).statusCode).toBe(403);
      expect((await f.db.query('SELECT 1 FROM sensitive_access_events WHERE org_id=$1', [user.orgId])).rowCount).toBe(0);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); await pending; }
  });
});
