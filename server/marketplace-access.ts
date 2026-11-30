import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { IdentityError, requireIdentity } from './auth.js';
import { publicMentorFromSnapshot } from './mentor-profiles.js';

export type MentorApplicationStatus = 'draft' | 'pending' | 'approved' | 'rejected' | 'suspended';
export type MarketplaceService = 'private_lesson' | 'human_review' | 'development_mentoring';

// Server-owned availability. Each service is enabled only with its complete flow.
// Neither organization settings, user profiles nor request parameters override it.
export const MARKETPLACE_SERVICES = Object.freeze({
  private_lesson: false,
  human_review: false,
  development_mentoring: false,
} as const);

export interface MarketplaceCapabilities {
  capabilities: {
    client: boolean;
    mentor: boolean;
    mentorApproved: boolean;
    publishOffers: boolean;
    submitProposals: boolean;
    contractServices: false;
    accessClientMaterials: false;
  };
  mentorApplication: { status: MentorApplicationStatus; revision: number } | null;
  services: typeof MARKETPLACE_SERVICES;
}

/** This guard must also protect service commands when they are introduced. */
export function assertMarketplaceServiceAvailable(service: MarketplaceService): void {
  if (!Object.hasOwn(MARKETPLACE_SERVICES, service) || !MARKETPLACE_SERVICES[service]) {
    throw new IdentityError(403, 'Este serviço ainda não está disponível para contratação.');
  }
}

/** Read the current identity inside the caller's transaction, including session revocation. */
export async function readMarketplaceCapabilities(
  request: FastifyRequest,
  client: PoolClient,
): Promise<MarketplaceCapabilities> {
  const actor = await requireIdentity(request, undefined, client);
  if (actor.org.kind !== 'matraca') {
    throw new IdentityError(403, 'O marketplace está disponível somente no espaço Matraca.');
  }
  const available = await client.query(
    `SELECT u.id FROM users u JOIN orgs o ON o.id=u.org_id
     WHERE u.id=$1 AND u.org_id=$2 AND u.privacy_erasure_started_at IS NULL
       AND o.privacy_erasure_started_at IS NULL`,
    [actor.user.id, actor.org.id],
  );
  if (!available.rowCount) throw new IdentityError(401, 'Entre na sua conta para continuar.');

  const mentor = actor.user.roles.includes('mentor');
  const application = mentor
    ? (await client.query<{ status: MentorApplicationStatus; revision: number }>(
      `SELECT status,revision FROM mentor_applications WHERE org_id=$1 AND user_id=$2 FOR SHARE`,
      [actor.org.id, actor.user.id],
    )).rows[0] ?? null
    : null;
  const approved = application?.status === 'approved';
  const snapshot = approved ? (await client.query<{published:unknown}>(`
    SELECT published FROM mentor_profiles WHERE org_id=$1 AND user_id=$2`,
  [actor.org.id, actor.user.id])).rows[0]?.published : null;
  const profile = publicMentorFromSnapshot(actor.user.id, snapshot, false);
  return {
    capabilities: {
      client: actor.user.roles.includes('student'),
      mentor,
      mentorApproved: approved,
      publishOffers: !!profile?.serviceCapabilities.length,
      submitProposals: !!profile?.serviceCapabilities.length,
      contractServices: false,
      accessClientMaterials: false,
    },
    mentorApplication: application,
    services: MARKETPLACE_SERVICES,
  };
}

export async function registerMarketplaceAccess(app: FastifyInstance): Promise<void> {
  app.get('/api/marketplace/capabilities', async request =>
    app.db.transaction(client => readMarketplaceCapabilities(request, client)));
}
