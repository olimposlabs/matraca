import type { Database } from '../db.js';
import { cancelEvaluationInTransaction } from '../evaluation/worker.js';
import { cancelMarketplaceMaterialReaders, waitForMarketplaceMaterialReaders } from '../marketplace-material-retention.js';
import type { DevStorage } from './storage.js';

type Store = Pick<DevStorage, 'abort' | 'purgeRecording' | 'purgeCommand' | 'purgeArtifacts'>;
type Scope = { orgId: string; studentId: string };

/** Retryable, scoped erasure for the synthetic tenant. No HTTP route invokes this operation. */
export async function purgeDevFixture(db: Database, storage: Store, { orgId, studentId }: Scope) {
  const target = await db.transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))', [orgId]);
    const params = [orgId, studentId];
    const allowed = await client.query(`SELECT u.id FROM users u JOIN orgs o ON o.id=u.org_id
      WHERE u.org_id=$1 AND u.id=$2 AND o.slug IN ('matraca-dev','parceiro-dev') AND 'student'=ANY(u.roles)
        AND u.email LIKE '%@example.test' FOR UPDATE OF u`, params);
    if (!allowed.rowCount) throw new Error('O expurgo exige um aluno sintético reconhecido.');
    await client.query(`UPDATE users SET status='suspended',privacy_erasure_started_at=COALESCE(privacy_erasure_started_at,now())
      WHERE org_id=$1 AND id=$2`, params);
    const recordings = (await client.query<{ id: string; object_key: string }>(`UPDATE recordings
      SET media_retired_at=COALESCE(media_retired_at,clock_timestamp())
      WHERE org_id=$1 AND student_id=$2 RETURNING id,object_key`, params)).rows;
    await cancelMarketplaceMaterialReaders(client, recordings.map(row => row.id), []);
    const evaluations = (await client.query<{ id: string }>('SELECT id FROM evaluation_requests WHERE org_id=$1 AND student_id=$2 ORDER BY id', params)).rows;
    await client.query('DELETE FROM sessions WHERE org_id=$1 AND user_id=$2', params);
    const uploads = (await client.query<{ id: string; object_key: string; multipart_id: string | null }>(
      'SELECT id,object_key,multipart_id FROM recording_uploads WHERE org_id=$1 AND student_id=$2', params,
    )).rows;
    return { recordings, evaluations, uploads };
  });
  for (const evaluation of target.evaluations) {
    await db.transaction(client => cancelEvaluationInTransaction(client, { orgId, studentId, requestId: evaluation.id },
      'Expurgo da fixture DEV'));
  }
  await waitForMarketplaceMaterialReaders(db, target.recordings.map(row => row.id), []);
  const keys = new Set(target.recordings.map(row => row.object_key));
  for (const row of target.uploads) {
    if (row.multipart_id) await storage.abort(row.object_key, row.multipart_id);
    keys.add(row.object_key);
    await storage.purgeCommand({ kind: 'recording', id: row.id });
  }
  for (const key of keys) await storage.purgeRecording(key);
  for (const row of target.evaluations) {
    await storage.purgeArtifacts(row.id);
    await storage.purgeCommand({ kind: 'evaluation', id: row.id });
    await storage.purgeCommand({ kind: 'mock-evaluation', id: row.id });
  }
  await db.transaction(async client => {
    const params = [orgId, studentId];
    await client.query(`UPDATE recordings SET media_removed_at=COALESCE(media_removed_at,clock_timestamp()),
      object_version_id=NULL,object_checksum=NULL,filename='midia-removida',objective='Conteúdo removido',probe='{}'
      WHERE org_id=$1 AND student_id=$2`, params);
    await client.query(`UPDATE evaluation_results SET report='{}',report_removed_at=COALESCE(report_removed_at,clock_timestamp())
      WHERE org_id=$1 AND student_id=$2`, params);
    await client.query("UPDATE evaluation_requests SET context='{}' WHERE org_id=$1 AND student_id=$2", params);
    await client.query('DELETE FROM upload_reservations WHERE org_id=$1 AND actor_id=$2', params);
    await client.query('DELETE FROM recording_uploads WHERE org_id=$1 AND student_id=$2', params);
    await client.query('UPDATE users SET privacy_erased_at=COALESCE(privacy_erased_at,clock_timestamp()) WHERE org_id=$1 AND id=$2', params);
  });
  return { recordings: target.recordings.length, evaluations: target.evaluations.length, uploads: target.uploads.length };
}
