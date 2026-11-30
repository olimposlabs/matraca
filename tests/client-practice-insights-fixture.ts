import type { AuthIdentity } from '../server/auth.js';
import { createClientJourneyFixture, type JourneyActor } from './client-journey-fixture.js';

export async function createPracticeInsightsFixture() {
  const f = await createClientJourneyFixture();
  async function identity(user: JourneyActor) {
    return (await f.call(user, '/api/auth/session')).json<AuthIdentity>();
  }
  async function attempt(user: JourneyActor, options: {
    recordingId?: string; goal?: { id: string; revision: number }; objective?: string;
    provider?: 'mock' | 'openai'; rubric?: string; video?: boolean; audio?: boolean;
    purpose?: 'free' | 'diagnostic'; scenario?: 'one_on_one' | 'executive' | 'audience';
    createdAt?: string; completedAt?: string;
  } = {}) {
    const recordingId = options.recordingId ?? (await f.recording(user, options.goal)).id;
    const objective = options.objective ?? 'Explicar a ação.', provider = options.provider ?? 'mock';
    const rubric = options.rubric ?? 'matraca-pilot-v1', video = options.video ?? false, audio = options.audio ?? true;
    const purpose = options.purpose ?? 'free', scenario = options.scenario ?? 'one_on_one';
    await f.db.query(`UPDATE recordings SET objective=$2,has_video=$3,purpose=$4,scenario=$5,has_audio=$7,
      created_at=COALESCE($6::timestamptz,created_at) WHERE id=$1`,
    [recordingId, objective, video, purpose, scenario, options.createdAt ?? null, audio]);
    const evaluationId = await f.evaluation(user, recordingId, true, provider);
    const context = {
      recording: { id: recordingId, hasAudio: audio, hasVideo: video }, objective,
      purpose, audienceScenario: scenario, rubricVersion: rubric,
      criteria: [{ id: 'clarity', title: 'Clareza', modality: 'both' }, { id: 'presence', title: 'Presença', modality: 'visual' }],
      learner: { private: 'PRIVATE_LEARNER_SENTINEL' },
    };
    const report = { provider, rubricVersion: rubric, overallLevel: 3, summary: 'PRIVATE_REPORT_SENTINEL',
      observations: [{ criterionId: 'clarity', level: 3, rationale: 'PRIVATE_REASON_SENTINEL' },
        { criterionId: 'presence', level: video ? 2 : null, recommendation: 'PRIVATE_RECOMMENDATION_SENTINEL' }] };
    await f.db.query(`UPDATE evaluation_requests SET context=$2,created_at=COALESCE($3::timestamptz,created_at),
      completed_at=COALESCE($4::timestamptz,completed_at) WHERE id=$1`,
    [evaluationId, context, options.createdAt ?? null, options.completedAt ?? null]);
    await f.db.query('UPDATE evaluation_results SET report=$2 WHERE request_id=$1', [evaluationId, report]);
    return { recordingId, evaluationId, context, report };
  }
  return { ...f, identity, attempt };
}
