import type { Database } from './db.js';
import type { LocalStorage } from './storage.js';

export const unreferencedMentorAsset = `
  NOT EXISTS (SELECT 1 FROM mentor_profiles p WHERE (p.org_id,p.user_id)=(a.org_id,a.user_id)
    AND a.id IN (p.avatar_asset_id,p.published_avatar_asset_id))
  AND NOT EXISTS (SELECT 1 FROM mentor_profile_proofs p WHERE p.asset_id=a.id
    AND (p.org_id,p.user_id)=(a.org_id,a.user_id))`;

export const dueMentorAsset = `(
  a.retired_at IS NOT NULL OR a.expires_at<=now()
  OR (a.created_at<=now()-interval '24 hours' AND ${unreferencedMentorAsset})
)`;

type RetiredAsset = { id: string; object_key: string };

export async function removeRetiredMentorAsset(db: Database, storage: LocalStorage, asset: RetiredAsset) {
  await storage.removeUploadObject(asset.object_key);
  await db.query(`UPDATE mentor_assets SET removed_at=clock_timestamp()
    WHERE id=$1 AND retired_at IS NOT NULL AND removed_at IS NULL`, [asset.id]);
}

export async function retireMentorAssets(db: Database, storage: LocalStorage, ids: string[], explicit: boolean) {
  let removed = 0;
  for (let offset = 0; offset < ids.length; offset += 100) {
    const retired = await db.transaction(async client => {
      const locked = await client.query<{ id: string }>(`SELECT id FROM mentor_assets
        WHERE id=ANY($1::uuid[]) AND removed_at IS NULL ORDER BY id FOR UPDATE`, [ids.slice(offset, offset + 100)]);
      // Attachment takes a share lock on the asset. Recheck references after acquiring the lock.
      return (await client.query<RetiredAsset>(`UPDATE mentor_assets a
        SET retired_at=COALESCE(retired_at,clock_timestamp())
        WHERE id=ANY($1::uuid[]) AND ($2::boolean OR ${dueMentorAsset})
        RETURNING id,object_key`, [locked.rows.map(asset => asset.id), explicit])).rows;
    });
    for (const asset of retired) {
      await removeRetiredMentorAsset(db, storage, asset);
      removed++;
    }
  }
  return removed;
}
