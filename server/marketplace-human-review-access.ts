import type { PoolClient } from 'pg';
import type { MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { readMarketplaceMaterialAccess } from './marketplace-material-access.js';
import type { MarketplaceOrderRow } from './marketplace-order-scope.js';
import { HumanReviewError } from './marketplace-human-review-contract.js';
import type { LocalStorage } from './storage.js';

export interface HumanReviewRecording {
  id: string; duration_us: string; has_audio: boolean; has_video: boolean;
  objective: string; scenario: 'one_on_one' | 'executive' | 'audience'; goal_id: string | null; goal_revision: number | null;
}

/** Caller holds the order and human-review aggregate before this helper takes grant/recording locks. No pool or nested transaction. */
export async function readHumanReviewMaterialAccess(client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
  grantId: string, services: MarketplaceServiceAvailability, storage: LocalStorage) {
  if (order.service_type !== 'human_review' || scope.actorSide === 'operator') throw new HumanReviewError(404, 'Avaliação humana não encontrada.');
  const resolved = await readMarketplaceMaterialAccess(client, scope, order, grantId, 'media', services);
  if (!resolved.ok) throw new HumanReviewError(resolved.status, 'O material autorizado não está disponível para este trabalho.');
  const { grant, resource, expiresAt, document } = resolved.access;
  if (document.serviceType !== 'human_review') throw new HumanReviewError(403, 'A finalidade do material não corresponde a este serviço.');
  const info = await storage.info(resource.recording.object_key).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info?.isFile() || info.size !== Number(resource.recording.byte_length)) throw new HumanReviewError(403, 'O arquivo autorizado não está disponível.');
  // The common guard already locked this exact owned recording; select only the pedagogical snapshot inputs.
  const recording = (await client.query<HumanReviewRecording>(`SELECT id,duration_us,has_audio,has_video,objective,scenario,goal_id,goal_revision
    FROM recordings WHERE id=$1 AND org_id=$2 AND student_id=$3`, [resource.recordingId, scope.orgId, scope.clientId])).rows[0];
  if (!recording) throw new HumanReviewError(404, 'Gravação não encontrada.');
  const serverNow = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
  if (expiresAt <= serverNow) throw new HumanReviewError(403, 'O prazo de acesso ao material terminou.');
  return { grant, recording, expiresAt, serverNow, document };
}

/** Delivered versions have their own pedagogical lifetime. Cancellation, media expiry or rollback cannot erase prior delivery. */
export async function humanReviewContentAccess(client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow) {
  const serverNow = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
  const actorAllowed = scope.actorSide === 'client' ? scope.clientActive
    : scope.actorSide === 'mentor' && scope.mentorApproved && !scope.blocked;
  const allowed = scope.actor.org.kind === 'matraca' && scope.actor.org.id === scope.orgId
    && scope.partiesAvailable && actorAllowed && order.service_type === 'human_review'
    && !order.source_removed_at && order.content_expires_at > serverNow;
  return { allowed, serverNow };
}
