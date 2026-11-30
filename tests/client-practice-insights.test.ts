import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ClientPracticeEvolution } from '../server/client-practice-insights.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import { createPracticeInsightsFixture } from './client-practice-insights-fixture.js';

describe('AV05 evolução privada e comparabilidade', () => {
  let f: Awaited<ReturnType<typeof createPracticeInsightsFixture>>;
  beforeAll(async () => { f = await createPracticeInsightsFixture(); });
  afterAll(async () => { await f?.close(); });

  it('inclui gravação sem pedido e conserva resultados anteriores quando uma reavaliação falha', async () => {
    const user = await f.actor(), saved = await f.recording(user), first = await f.attempt(user);
    const later = await f.evaluation(user, first.recordingId);
    await f.db.query("UPDATE evaluation_requests SET status='failed',error_code='invalid',completed_at=clock_timestamp() WHERE id=$1", [later]);
    const response = await f.call(user, '/api/me/evolution');
    expect(response.statusCode).toBe(200);
    const data = response.json<ClientPracticeEvolution>();
    expect(data).toMatchObject({ page: 1, pageSize: 20, hasMore: false, comparisonScope: 'current_page' });
    expect(data.attempts).toHaveLength(3);
    expect(data.attempts.find(item => item.id === saved.id)).toMatchObject({ evaluationId: null, provider: null, status: 'saved', scores: [], comparisonGroupId: null });
    expect(data.attempts.find(item => item.id === first.evaluationId)).toMatchObject({ status: 'completed', reportState: 'available', rubricVersion: 'matraca-pilot-v1' });
    expect(data.attempts.find(item => item.id === later)).toMatchObject({ status: 'failed', reportState: 'none', rubricVersion: null, scores: [] });
    expect(response.body).not.toMatch(/PRIVATE_|fingerprint|rationale|recommendation|learner/u);
    const audit = await f.db.query("SELECT action,target_id,outcome FROM sensitive_access_events WHERE org_id=$1", [user.orgId]);
    expect(audit.rows).toEqual([{ action: 'evaluation_history', target_id: user.userId, outcome: 'allowed' }]);
  });

  it('compara apenas a chave completa, normaliza NFC e conserva nível não observável como null', async () => {
    const user = await f.actor(), goal = (await f.goal(user)).goal, otherGoal = (await f.goal(user, 'Outra meta')).goal;
    const base = await f.attempt(user, { goal });
    const equal = await f.attempt(user, { goal, objective: 'Explicar a ação.'.normalize('NFD') });
    await f.db.query('UPDATE practice_goals SET revision=2 WHERE id=$1', [goal.id]);
    const variants = [
      { goal: otherGoal }, { goal: { ...goal, revision: 2 } }, { video: true }, { video: true, audio: false }, { provider: 'openai' as const },
      { rubric: 'outra-rubrica' }, { purpose: 'diagnostic' as const }, { scenario: 'audience' as const }, { objective: 'Outra intenção.' },
    ];
    for (const variation of variants) await f.attempt(user, { goal, ...variation });
    const data = (await f.call(user, '/api/me/evolution')).json<ClientPracticeEvolution>();
    const group = data.comparisonGroups.find(item => item.attemptIds.includes(base.evaluationId))!;
    expect(new Set(group.attemptIds)).toEqual(new Set([base.evaluationId, equal.evaluationId]));
    expect(group.distinctRecordings).toBe(2);
    expect(group.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(group.objective).toBe('Explicar a ação.');
    expect(data.comparisonGroups).toHaveLength(10);
    expect(new Set(data.comparisonGroups.map(item => item.modality))).toEqual(new Set(['audio_only', 'video_only', 'audio_video']));
    expect(data.attempts.find(item => item.id === base.evaluationId)?.scores.find(item => item.criterionId === 'presence')?.level).toBeNull();
  });

  it('duas avaliações da mesma mídia não equivalem a duas práticas e grupos são somente da página', async () => {
    const user = await f.actor(), first = await f.attempt(user);
    const repeated = await f.attempt(user, { recordingId: first.recordingId });
    let data = (await f.call(user, '/api/me/evolution')).json<ClientPracticeEvolution>();
    expect(data.comparisonGroups).toHaveLength(1);
    expect(data.comparisonGroups[0]).toMatchObject({ distinctRecordings: 1, attemptIds: expect.any(Array) });
    expect(data.comparisonGroups[0].attemptIds).toEqual([repeated.evaluationId]);
    const other = await f.attempt(user);
    data = (await f.call(user, '/api/me/evolution')).json<ClientPracticeEvolution>();
    expect(new Set(data.comparisonGroups[0].attemptIds)).toEqual(new Set([repeated.evaluationId, other.evaluationId]));
    expect(data.comparisonGroups[0].distinctRecordings).toBe(2);
    expect(data.attempts).toHaveLength(3);
    data = (await f.call(user, '/api/me/evolution?pageSize=1')).json<ClientPracticeEvolution>();
    expect(data).toMatchObject({ hasMore: true, comparisonScope: 'current_page' });
    expect(data.comparisonGroups[0]).toMatchObject({ distinctRecordings: 1, attemptIds: [data.attempts[0].id] });
    const second = (await f.call(user, '/api/me/evolution?pageSize=1&page=2')).json<ClientPracticeEvolution>();
    expect(second.attempts[0].id).not.toBe(data.attempts[0].id);
  });

  it('mídia removida conserva comparação disponível; relatório/contexto expurgado nunca recompõe classificação', async () => {
    const user = await f.actor(), goal = (await f.goal(user, 'PRIVATE_GOAL_STILL_CURRENT')).goal;
    const first = await f.attempt(user, { goal }), second = await f.attempt(user, { goal });
    await f.db.query('UPDATE recordings SET media_retired_at=clock_timestamp(),media_removed_at=clock_timestamp() WHERE id=$1', [first.recordingId]);
    let data = (await f.call(user, '/api/me/evolution')).json<ClientPracticeEvolution>();
    expect(data.comparisonGroups[0].distinctRecordings).toBe(2);
    expect(data.attempts.find(item => item.id === first.evaluationId)?.mediaAvailable).toBe(false);
    await f.db.query("UPDATE evaluation_requests SET context='{}' WHERE id=$1", [second.evaluationId]);
    data = (await f.call(user, '/api/me/evolution')).json<ClientPracticeEvolution>();
    expect(data.attempts.find(item => item.id === second.evaluationId)).toMatchObject({ reportState: 'available', rubricVersion: null, overallLevel: null, scores: [], comparisonGroupId: null });
    await f.db.query("UPDATE recordings SET created_at=now()-interval '400 days' WHERE id=$1", [first.recordingId]);
    await f.db.query("UPDATE evaluation_requests SET created_at=now()-interval '400 days' WHERE id=$1", [first.evaluationId]);
    await f.db.query("UPDATE evaluation_results SET created_at=now()-interval '400 days' WHERE request_id=$1", [first.evaluationId]);
    const plan = await privacyPlan(f.db, f.storage, {});
    await applyPrivacy(f.db, f.storage, {}, plan.fingerprint);
    const response = await f.call(user, '/api/me/evolution'); data = response.json<ClientPracticeEvolution>();
    expect(data.attempts.find(item => item.id === first.evaluationId)).toMatchObject({ reportState: 'removed', objective: null,
      rubricVersion: null, overallLevel: null, scores: [], comparisonGroupId: null, goalId: goal.id });
    expect(data.comparisonGroups).toEqual([]);
    expect(response.body).not.toContain('PRIVATE_GOAL_STILL_CURRENT');
  });

  it('nega filtros de terceiros e não amplia papéis, realm ou parâmetros da leitura', async () => {
    const user = await f.actor(), goal = (await f.goal(user)).goal;
    await f.attempt(user, { goal });
    const peer = await f.seedUser({ org: user }), sameOrg = { ...peer, cookie: await f.seedSession(peer) }, foreign = await f.actor();
    for (const outsider of [sameOrg, foreign]) {
      expect((await f.call(outsider, '/api/me/evolution')).json().attempts).toEqual([]);
      expect((await f.call(outsider, `/api/me/evolution?goalId=${goal.id}`)).statusCode).toBe(404);
    }
    for (const [kind, roles] of [['matraca', ['mentor']], ['matraca', ['teacher']], ['partner', ['student']], ['backoffice', ['operator']]] as const) {
      const denied = await f.actor(kind, [...roles]);
      expect((await f.call(denied, '/api/me/evolution')).statusCode).toBe(403);
    }
    for (const query of ['pageSize=51', 'page=1001', 'studentId=' + peer.userId, 'provider=openai'])
      expect((await f.call(user, `/api/me/evolution?${query}`)).statusCode).toBe(400);
    expect((await f.call(user, `/api/me/evolution?goalId=${goal.id}`)).json().attempts).toHaveLength(1);
  });
});
