import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newOfferDraft } from '../server/mentor-offer-schema.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import type { MarketplaceProposal, ProposalPreview } from '../server/marketplace-proposals.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import type { MarketplaceSelection } from '../server/marketplace-selection-state.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { createMentorProfileFixture, professional } from './mentor-profile-fixture.js';

const own = '/api/marketplace/me/requests';
const board = '/api/marketplace/requests';
const proposals = '/api/marketplace/proposals';
const notes = 'Dado privado do cliente conservado só no briefing.';
const brief = {
  ...newRequestDraft('human_review'), title: 'Revisar minha apresentação',
  objective: 'Preciso de uma avaliação humana sobre a clareza da apresentação.',
  language: 'Português', privateNotes: notes, publicationDays: 7,
};
function draft(priceCents: number) {
  return {
    ...newOfferDraft('human_review'), title: 'Avaliação profissional', description: 'Vou revisar sua apresentação com exemplos claros.',
    language: 'Português', priceCents, objectives: ['Clareza'], included: ['Avaliação detalhada e comentários'],
    requiredInputs: ['Uma avaliação em áudio ou vídeo'], excluded: [],
  };
}

describe('AV08: propostas privadas, comparação e seleção provisória', () => {
  let f: Awaited<ReturnType<typeof createMentorProfileFixture>>;
  beforeAll(async () => { f = await createMentorProfileFixture(); });
  afterAll(async () => { await f?.close(); });

  async function setup() {
    const org = await f.tenant(), operator = await f.actor('backoffice', ['operator']);
    async function account(role: 'student' | 'mentor'): Promise<JourneyActor> {
      const user = await f.seedUser({ org, roles: [role] });
      const person = { ...user, cookie: await f.seedSession(user) };
      if (role === 'mentor') {
        await f.db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [org.orgId, person.userId]);
        expect((await f.save(person, 0, professional)).statusCode).toBe(200);
        expect((await f.submit(person)).statusCode).toBe(200);
        expect((await f.decide(operator, person, 'approve')).statusCode).toBe(200);
      }
      return person;
    }
    const [student, first, second, stranger] = await Promise.all([account('student'), account('mentor'), account('mentor'), account('student')]);
    return { student, first, second, stranger, operator };
  }

  async function publishRequest(student: JourneyActor, request?: OwnRequest) {
    if (!request) {
      const response = await f.call(student, own, 'POST', { clientKey: randomUUID(), draft: brief });
      expect(response.statusCode, response.body).toBe(201);
      request = response.json<OwnRequest>();
    }
    const response = await f.call(student, `${own}/${request.id}/publish`, 'POST', {
      expectedRevision: request.revision, previewConfirmed: true,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<OwnRequest>();
  }

  async function terms(mentor: JourneyActor, request: OwnRequest, priceCents: number, validForHours = 12) {
    const input = { expectedRequestVersion: request.published!.version, draft: draft(priceCents), validForHours };
    const response = await f.call(mentor, `${board}/${request.id}/proposals/preview`, 'POST', input);
    expect(response.statusCode, response.body).toBe(200);
    const preview = response.json<ProposalPreview>();
    expect(preview.document.priceCents).toBe(priceCents);
    return { ...input, policyVersion: preview.policyVersion };
  }

  async function send(mentor: JourneyActor, request: OwnRequest, priceCents: number, validForHours = 12) {
    const payload = { ...await terms(mentor, request, priceCents, validForHours), clientKey: randomUUID() };
    const response = await f.call(mentor, `${board}/${request.id}/proposals`, 'POST', payload);
    expect(response.statusCode, response.body).toBe(201);
    return { proposal: response.json<{proposal: MarketplaceProposal}>().proposal, payload };
  }

  function selection(student: JourneyActor, request: OwnRequest, proposal: MarketplaceProposal, clientKey = randomUUID()) {
    return f.call(student, `${own}/${request.id}/select`, 'POST', {
      clientKey, expectedRequestRevision: request.revision, proposalId: proposal.id,
      expectedProposalRevision: proposal.revision, proposalVersion: proposal.version,
    });
  }

  async function readRequest(student: JourneyActor, id: string) {
    const response = await f.call(student, `${own}/${id}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<OwnRequest>();
  }

  it('prévia não escreve, reenvio preserva identidade e terceiros não veem propostas concorrentes', async () => {
    const { student, first, second, stranger } = await setup();
    const request = await publishRequest(student), path = `${board}/${request.id}/proposals`;
    await terms(first, request, 11000);
    expect((await f.db.query('SELECT 1 FROM marketplace_proposals WHERE request_id=$1', [request.id])).rowCount).toBe(0);
    const a = await send(first, request, 11000), b = await send(second, request, 13500);
    const replay = await f.call(first, path, 'POST', a.payload);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().proposal.id).toBe(a.proposal.id);
    expect((await f.call(first, path, 'POST', { ...a.payload, draft: draft(12000) })).statusCode).toBe(409);
    expect((await f.call(first, `${proposals}/${b.proposal.id}`)).statusCode).toBe(404);
    expect((await f.call(stranger, `${proposals}/${a.proposal.id}`)).statusCode).toBe(404);
    expect((await f.call(stranger, `${own}/${request.id}/proposals`)).statusCode).toBe(404);
    const compared = await f.call(student, `${own}/${request.id}/proposals`);
    expect(compared.statusCode, compared.body).toBe(200);
    expect(compared.json().proposals.map((item: MarketplaceProposal) => item.document.priceCents).sort()).toEqual([11000, 13500]);
    expect(compared.body).not.toContain(notes);
    const ownList = (await f.call(first, '/api/marketplace/me/proposals')).json().proposals;
    expect(ownList.map((item: MarketplaceProposal) => item.id)).toEqual([a.proposal.id]);
  });

  it('reuso concorrente da chave em pedidos diferentes tem um vencedor e um conflito', async () => {
    const { student, first } = await setup();
    const [a, b] = await Promise.all([publishRequest(student), publishRequest(student)]);
    const sharedKey = randomUUID(), payload = await terms(first, a, 11000);
    const responses = await Promise.all([a, b].map(request => f.call(first, `${board}/${request.id}/proposals`, 'POST', {
      ...payload, expectedRequestVersion: request.published!.version, clientKey: sharedKey,
    })));
    expect(responses.map(response => response.statusCode).sort(), responses.map(response => response.body).join('\n')).toEqual([201, 409]);
    expect((await f.db.query('SELECT 1 FROM marketplace_proposals WHERE org_id=$1 AND mentor_id=$2 AND client_key=$3',
      [first.orgId, first.userId, sharedKey])).rowCount).toBe(1);
  });

  it('seleciona um vencedor concorrente, preserva replay e permite liberar sem cobrar', async () => {
    const { student, first, second } = await setup();
    const request = await publishRequest(student);
    const a = (await send(first, request, 10000)).proposal, b = (await send(second, request, 12000)).proposal;
    const keys = [randomUUID(), randomUUID()];
    const outcomes = await Promise.all([selection(student, request, a, keys[0]), selection(student, request, b, keys[1])]);
    expect(outcomes.map(item => item.statusCode).sort(), outcomes.map(item => item.body).join('\n')).toEqual([200, 409]);
    const winnerIndex = outcomes.findIndex(item => item.statusCode === 200);
    const winner = winnerIndex === 0 ? a : b, winnerActor = winnerIndex === 0 ? first : second;
    const held = outcomes[winnerIndex].json<{ selection: MarketplaceSelection; requestRevision: number }>();
    expect(held.selection).toMatchObject({ status: 'reserved', proposalId: winner.id, proposalVersion: winner.version });
    expect(Date.parse(held.selection.expiresAt) - Date.parse(held.selection.serverNow)).toBeLessThanOrEqual(15 * 60 * 1000);
    expect((await selection(student, request, winner, keys[winnerIndex])).json().selection.id).toBe(held.selection.id);
    expect((await f.call(winnerActor, `${proposals}/${winner.id}/withdraw`, 'POST', { expectedRevision: winner.revision })).statusCode).toBe(409);
    const released = await f.call(student, `${own}/${request.id}/release-selection`, 'POST', {
      selectionId: held.selection.id, expectedRequestRevision: held.requestRevision,
    });
    expect(released.statusCode, released.body).toBe(200);
    expect(released.json()).toMatchObject({ requestStatus: 'open', selection: { id: held.selection.id, status: 'released' } });
    expect((await selection(student, request, winner, keys[winnerIndex])).json().selection.status).toBe('released');
    expect((await f.db.query("SELECT 1 FROM marketplace_selections WHERE request_id=$1 AND status='reserved'", [request.id])).rowCount).toBe(0);
    expect((await f.db.query('SELECT 1 FROM commerce_orders WHERE org_id=$1', [student.orgId])).rowCount).toBe(0);
    expect((await f.db.query('SELECT 1 FROM wallets WHERE user_id=ANY($1::uuid[])', [[first.userId, second.userId]])).rowCount).toBe(0);
  });

  it('mudança publicada do pedido deixa antiga proposta privada e exige revisão nova', async () => {
    const { student, first } = await setup();
    const request = await publishRequest(student), a = (await send(first, request, 10000)).proposal;
    const edited = await f.call(student, `${own}/${request.id}`, 'PUT', {
      expectedRevision: request.revision, draft: { ...brief, title: 'Revisar outra situação de fala' },
    });
    expect(edited.statusCode, edited.body).toBe(200);
    const newer = await publishRequest(student, edited.json<OwnRequest>());
    const prior = await f.call(student, `${proposals}/${a.id}`);
    expect(prior.json().proposal).toMatchObject({ status: 'outdated', eligibleForSelection: false, version: 1 });
    expect((await selection(student, newer, a)).statusCode).toBe(409);
    expect((await f.call(first, `${proposals}/${a.id}`, 'PUT', {
      ...await terms(first, newer, 14000), expectedRevision: a.revision + 1,
    })).statusCode).toBe(409);
    const revised = await f.call(first, `${proposals}/${a.id}`, 'PUT', {
      ...await terms(first, newer, 14000), expectedRevision: a.revision,
    });
    expect(revised.statusCode, revised.body).toBe(200);
    expect(revised.json().proposal).toMatchObject({ id: a.id, version: 2, requestVersion: 2, document: { priceCents: 14000 } });
    const versions = (await f.call(student, `${proposals}/${a.id}/versions`)).json().versions;
    expect(versions.map((v: {document: {priceCents: number}}) => v.document.priceCents)).toEqual([14000, 10000]);
  });

  it('expiração observada do banco libera escolha sem exigir uma recarga de revisão artificial', async () => {
    const { student, first, second } = await setup();
    const request = await publishRequest(student);
    const a = (await send(first, request, 10000)).proposal, b = (await send(second, request, 13000)).proposal;
    const old = randomUUID();
    await f.db.query(`INSERT INTO marketplace_selections(id,org_id,request_id,client_id,mentor_id,proposal_id,
      proposal_version,request_version,client_key,fingerprint,created_at,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,1,1,$7,$8,now()-interval '15 minutes',now()-interval '1 minute')`,
    [old, student.orgId, request.id, student.userId, first.userId, a.id, randomUUID(), 'f'.repeat(64)]);
    await f.db.query("UPDATE marketplace_requests SET status='selection_reserved',revision=revision+1 WHERE id=$1", [request.id]);
    const fresh = await readRequest(student, request.id);
    expect(fresh).toMatchObject({ effectiveStatus: 'open', selection: { id: old, status: 'expired' } });
    const selected = await selection(student, fresh, b);
    expect(selected.statusCode, selected.body).toBe(200);
    expect(selected.json()).toMatchObject({ requestStatus: 'selection_reserved', selection: { proposalId: b.id } });
    expect((await f.db.query('SELECT status,ended_reason FROM marketplace_selections WHERE id=$1', [old])).rows[0])
      .toEqual({ status: 'expired', ended_reason: 'expired' });
  });

  it('reaprovação do mentor não ressuscita a reserva encerrada pela suspensão', async () => {
    const { student, first, second, operator } = await setup();
    const request = await publishRequest(student);
    const a = (await send(first, request, 10000)).proposal, b = (await send(second, request, 13000)).proposal;
    expect((await selection(student, request, a)).statusCode).toBe(200);
    expect((await f.decide(operator, first, 'suspend')).statusCode).toBe(200);
    expect((await f.decide(operator, first, 'reopen')).statusCode).toBe(200);
    expect((await f.submit(first)).statusCode).toBe(200);
    expect((await f.decide(operator, first, 'approve')).statusCode).toBe(200);
    const view = await readRequest(student, request.id);
    expect(view).toMatchObject({ effectiveStatus: 'open', selection: { proposalId: a.id, status: 'released' } });
    const newWinner = await selection(student, view, b);
    expect(newWinner.statusCode, newWinner.body).toBe(200);
    expect(newWinner.json().selection.proposalId).toBe(b.id);
    const stale = await f.call(student, `${proposals}/${a.id}`);
    expect(stale.json().proposal).toMatchObject({ eligibleForSelection: false, mentor: { avatarUrl: null } });
  });

  it('expurgo de um mentor limpa o par, encerra a reserva e preserva o pedido e a proposta alheia', async () => {
    const { student, first, second } = await setup();
    const request = await publishRequest(student);
    const a = (await send(first, request, 10000)).proposal, b = (await send(second, request, 13000)).proposal;
    const path = `${proposals}/${a.id}/messages`;
    for (const who of [student, first]) {
      const message = await f.call(who, path, 'POST', { clientKey: randomUUID(), expectedProposalVersion: a.version, body: 'Mensagem sintética da negociação.' });
      expect(message.statusCode, message.body).toBe(201);
    }
    expect((await selection(student, request, a)).statusCode).toBe(200);
    const scope = { orgId: first.orgId, userId: first.userId };
    const preview = await privacyPlan(f.db, f.storage, scope);
    expect(preview.marketplace).toMatchObject({ requests: 0, proposals: 1, proposalVersions: 1, messages: 2, selections: 1 });
    await applyPrivacy(f.db, f.storage, scope, preview.fingerprint);
    expect((await f.call(student, `${proposals}/${a.id}`)).statusCode).toBe(404);
    expect((await f.call(student, path)).statusCode).toBe(404);
    expect((await f.db.query('SELECT 1 FROM marketplace_messages WHERE proposal_id=$1', [a.id])).rowCount).toBe(0);
    expect((await readRequest(student, request.id)).effectiveStatus).toBe('open');
    expect((await f.call(student, `${proposals}/${b.id}`)).json().proposal).toMatchObject({ eligibleForSelection: true, id: b.id });
  });
});
