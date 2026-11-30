import type { PoolClient } from 'pg';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { marketplaceRecordingMimeTypes, marketplaceRecordingPurposes, materialCoverageUntil } from './marketplace-material-policy.js';
import { MarketplaceOrderError } from './marketplace-order-contract.js';
import type { PublishedOfferDocument } from './mentor-offer-schema.js';
import type { LocalStorage } from './storage.js';

/** Checks readiness without creating a recording reference or granting anyone access. */
export async function hasMarketplaceReviewRecording(
  client: PoolClient, storage: LocalStorage, scope: MarketplaceParticipantsScope,
  document: PublishedOfferDocument, contentExpiresAt: Date,
) {
  if (document.serviceType !== 'human_review') return true;
  const { supportedMedia, maxRecordingSeconds } = document.details;
  const { now } = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0];
  const horizon = materialCoverageUntil(document, now)!;
  if (contentExpiresAt < horizon) return false;
  const candidates = (await client.query<{ object_key: string; byte_length: string; expires_at: Date }>(`
    SELECT object_key,byte_length,created_at+interval '720 hours' AS expires_at FROM recordings
    WHERE org_id=$1 AND student_id=$2 AND purpose=ANY($3::text[]) AND mime_type=ANY($4::text[])
      AND media_retired_at IS NULL AND media_removed_at IS NULL
      AND created_at >= $8::timestamptz-interval '720 hours' AND duration_us<=$5
      AND ((has_video AND $6) OR (NOT has_video AND has_audio AND $7))
    ORDER BY created_at DESC,id`, [scope.orgId, scope.clientId, marketplaceRecordingPurposes, marketplaceRecordingMimeTypes,
    maxRecordingSeconds * 1_000_000, supportedMedia.includes('video'), supportedMedia.includes('audio'), horizon])).rows;
  for (const candidate of candidates) {
    const info = await storage.info(candidate.object_key).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (info?.isFile() && info.size === Number(candidate.byte_length)) {
      const { now: checkedAt } = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0];
      const requiredUntil = materialCoverageUntil(document, checkedAt)!;
      return candidate.expires_at >= requiredUntil && contentExpiresAt >= requiredUntil;
    }
  }
  return false;
}

export function missingMarketplaceReviewRecording() {
  return new MarketplaceOrderError(409, 'Prepare uma gravação compatível e disponível até o prazo de entrega e resposta para contratar esta avaliação.');
}
