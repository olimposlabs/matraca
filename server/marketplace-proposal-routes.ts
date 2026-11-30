import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import { withMarketplaceActor, withMarketplacePair } from './marketplace-access-scope.js';
import {
  listMarketplaceProposals, listProposalVersions, MarketplaceProposalError, previewMarketplaceProposal, readMarketplaceProposal,
  reviseMarketplaceProposal, sendMarketplaceProposal, withdrawMarketplaceProposal,
} from './marketplace-proposals.js';
import { releaseMarketplaceSelection, selectMarketplaceProposal } from './marketplace-selections.js';
import { offerDraftSchema } from './mentor-offer-schema.js';

const revision = z.number().int().min(1).max(2_147_483_647);
const preview = z.object({ expectedRequestVersion: revision, draft: offerDraftSchema, validForHours: z.number().int().min(1).max(720) }).strict();
const confirm = preview.extend({ policyVersion: z.string().regex(/^[a-z0-9.-]{1,100}$/u) });
const send = confirm.extend({ clientKey: z.uuid() });
const revise = confirm.extend({ expectedRevision: revision });
const withdraw = z.object({ expectedRevision: revision }).strict();
const select = z.object({ clientKey: z.uuid(), expectedRequestRevision: revision, proposalId: z.uuid(),
  expectedProposalRevision: revision, proposalVersion: revision }).strict();
const release = z.object({ expectedRequestRevision: revision, selectionId: z.uuid() }).strict();
const requestId = z.object({ requestId: z.uuid() });
const proposalId = z.object({ proposalId: z.uuid() });
const paging = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
}).strict();
const ownPaging = paging.extend({ requestId: z.uuid().optional() });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new MarketplaceProposalError(400, 'Confira os dados da proposta.');
  return result.data;
}

export async function registerMarketplaceProposals(app: FastifyInstance) {
  const base = '/api/marketplace';
  const byRequest = `${base}/requests/:requestId/proposals`;
  const byProposal = `${base}/proposals/:proposalId`;
  const ownRequest = `${base}/me/requests/:requestId`;
  const bounded = { bodyLimit: 32768 };
  app.post(`${byRequest}/preview`, bounded, request => {
    assertMutation(request);
    const target = parse(requestId, request.params), terms = parse(preview, request.body);
    return withMarketplacePair(request, target, { write: false, lockLevel: 'request' },
      (client, scope) => previewMarketplaceProposal(client, scope, terms));
  });
  app.post(byRequest, bounded, async (request, reply) => {
    assertMutation(request);
    const target = parse(requestId, request.params), terms = parse(send, request.body);
    const result = await withMarketplacePair(request, target, { write: true, lockLevel: 'request' },
      (client, scope) => sendMarketplaceProposal(client, scope, terms));
    return reply.code(result.created ? 201 : 200).send({ proposal: result.proposal });
  });
  app.get(`${base}/me/proposals`, request => {
    const input = parse(ownPaging, request.query);
    return withMarketplaceActor(request, 'mentor', (client, actor) => listMarketplaceProposals(client, actor, 'mentor', input));
  });
  app.get(`${ownRequest}/proposals`, request => {
    const { requestId: id } = parse(requestId, request.params), input = parse(paging, request.query);
    return withMarketplaceActor(request, 'student', (client, actor) =>
      listMarketplaceProposals(client, actor, 'client', { ...input, requestId: id }));
  });
  app.get(byProposal, request => withMarketplacePair(request, parse(proposalId, request.params), { write: false },
    async (client, scope) => ({ proposal: await readMarketplaceProposal(client, scope) })));
  app.get(`${byProposal}/versions`, request => {
    const input = parse(paging, request.query);
    return withMarketplacePair(request, parse(proposalId, request.params), { write: false },
      (client, scope) => listProposalVersions(client, scope, input));
  });
  app.put(byProposal, bounded, request => {
    assertMutation(request);
    const input = parse(revise, request.body);
    return withMarketplacePair(request, parse(proposalId, request.params), { write: true },
      async (client, scope) => ({ proposal: await reviseMarketplaceProposal(client, scope, input) }));
  });
  app.post(`${byProposal}/withdraw`, bounded, request => {
    assertMutation(request);
    const input = parse(withdraw, request.body);
    return withMarketplacePair(request, parse(proposalId, request.params), { write: true },
      async (client, scope) => ({ proposal: await withdrawMarketplaceProposal(client, scope, input.expectedRevision) }));
  });
  app.post(`${ownRequest}/select`, bounded, request => {
    assertMutation(request);
    const target = parse(requestId, request.params), input = parse(select, request.body);
    return withMarketplacePair(request, { proposalId: input.proposalId }, { write: true },
      (client, scope) => selectMarketplaceProposal(client, scope, target.requestId, input));
  });
  app.post(`${ownRequest}/release-selection`, bounded, request => {
    assertMutation(request);
    const target = parse(requestId, request.params), input = parse(release, request.body);
    return withMarketplaceActor(request, 'student', (client, actor) => releaseMarketplaceSelection(client, actor, target.requestId, input));
  });
}
