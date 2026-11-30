import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertMutation, requireIdentity } from './auth.js';
import type { MarketplaceServiceAvailability } from './marketplace-access.js';
import {
  MarketplaceMaterialError, materialCandidatesSchema, materialGrantPath, materialGrantSchema,
  materialPreviewSchema, materialRevokeSchema,
} from './marketplace-material-contract.js';
import {
  grantMarketplaceMaterial, listMarketplaceMaterialCandidates, listMarketplaceMaterials,
  previewMarketplaceMaterial, revokeMarketplaceMaterial,
} from './marketplace-materials.js';
import { marketplaceOrderPath } from './marketplace-order-contract.js';
import { notifyMarketplaceMaterialReaders } from './marketplace-material-leases.js';

const bodyLimit = { bodyLimit: 8192 };

function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const value = schema.safeParse(input);
  if (!value.success) throw new MarketplaceMaterialError(400, 'Confira os dados do consentimento.');
  return value.data;
}

export async function registerMarketplaceMaterialCommands(
  app: FastifyInstance, services: MarketplaceServiceAvailability,
) {
  const base = '/api/marketplace/orders/:id/materials';
  app.get(base, request => listMarketplaceMaterials(request, parse(marketplaceOrderPath, request.params).id, services));
  app.get(`${base}/candidates`, request => listMarketplaceMaterialCandidates(request,
    parse(marketplaceOrderPath, request.params).id, parse(materialCandidatesSchema, request.query), services));
  app.post(`${base}/preview`, bodyLimit, request => {
    assertMutation(request);
    return previewMarketplaceMaterial(request, parse(marketplaceOrderPath, request.params).id,
      parse(materialPreviewSchema, request.body), services);
  });
  app.post(`${base}/grants`, bodyLimit, async (request, reply) => {
    assertMutation(request);
    const { materials, replay, invalidatedGrantIds } = await grantMarketplaceMaterial(request,
      parse(marketplaceOrderPath, request.params).id, parse(materialGrantSchema, request.body), services);
    if (invalidatedGrantIds?.length) await notifyMarketplaceMaterialReaders(app.db, { grantIds: invalidatedGrantIds }).catch(() => {});
    return reply.code(replay ? 200 : 201).send({ materials, replay });
  });
  app.post(`${base}/:grantId/revoke`, bodyLimit, async request => {
    assertMutation(request);
    const { id, grantId } = parse(materialGrantPath, request.params);
    const { materials, replay, invalidatedGrantIds } = await revokeMarketplaceMaterial(request, id, grantId,
      parse(materialRevokeSchema, request.body), services);
    if (invalidatedGrantIds?.length) await notifyMarketplaceMaterialReaders(app.db, { grantIds: invalidatedGrantIds }).catch(() => {});
    return { materials, replay };
  });
  app.get('/api/backoffice/marketplace/orders/:id/materials', async request => {
    const actor = await requireIdentity(request, ['operator']);
    if (actor.org.kind !== 'backoffice') throw new MarketplaceMaterialError(403, 'Use a área de operação.');
    return listMarketplaceMaterials(request, parse(marketplaceOrderPath, request.params).id, services, { allowOperator: true });
  });
}
