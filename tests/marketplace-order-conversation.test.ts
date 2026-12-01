import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MessagesPage, OperatorReportDetail, ReportsPage } from '../server/marketplace-conversation-contract.js';
import type { MarketplaceMaterialsView, MaterialPreview } from '../server/marketplace-material-contract.js';
import type {
  MarketplaceOrderConversationPage, MarketplaceOrderConversationReport, OperatorMarketplaceOrderReportDetail,
} from '../server/marketplace-order-conversation-contract.js';
import type { CheckoutSource, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { MarketplaceProposal, ProposalPreview } from '../server/marketplace-proposals.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { completeOffer, offerProfessional } from './mentor-offer-fixture.js';
import { createMarketplaceOrderFixture, orders, ownOrders } from './marketplace-order-fixture.js';

const requests = '/api/marketplace/me/requests';
const proposals = '/api/marketplace/proposals';
const operatorReports = '/api/backoffice/marketplace/order-reports';
const path = (id: string) => `${orders}/${id}/conversation`;

describe('AV14 conversa de pedido de serviço', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  let fixedNow: number | null = null;
  beforeAll(async () => {
    f = await createMarketplaceOrderFixture({ services: ['human_review'] }, {
      offsetMs: dbNow => fixedNow === null ? 0 : fixedNow - dbNow.getTime(),
    });
  });
  beforeEach(() => { fixedNow = null; });
  afterAll(async () => { await f?.close(); });

  async function pay(customer: JourneyActor, order: MarketplaceOrder) {
    const response = await f.call(customer, `${orders}/${order.id}/simulate-payment`, 'POST', { eventId: randomUUID() });
    expect(response.statusCode, response.body).toBe(200);
    const paid = response.json<{ order: MarketplaceOrder }>().order;
    expect(paid).toMatchObject({ paymentStatus: 'approved', status: 'awaiting_inputs' });
    return paid;
  }

  async function offer(mentor: JourneyActor): Promise<CheckoutSource> {
    const result = await f.offer(mentor, 'human_review');
    return { kind: 'offer', offerId: result.id, offerVersion: 1 };
  }

  async function read(actor: JourneyActor, id: string) {
    const response = await f.call(actor, path(id));
    expect(response.statusCode, response.body).toBe(200);
    return response.json<MarketplaceOrderConversationPage>();
  }

  const send = (actor: JourneyActor, id: string, body: string, expectedRevision: number, clientKey = randomUUID(), grantId?: string) =>
    f.call(actor, path(id) + '/messages', 'POST', { expectedRevision, clientKey, body, ...(grantId ? { grantId } : {}) });

  const report = (actor: JourneyActor, id: string, messageId: string | null, clientKey = randomUUID()) =>
    f.call(actor, path(id) + '/reports', 'POST', { clientKey, messageId, category: 'other', description: 'Contexto sintético para moderação.' });

  it('inicia vazio, serializa CAS e reenvio, persiste leitura e modera só a mensagem denunciada', async () => {
    const { customer, mentor, stranger, operator } = await f.setup();
    const { order } = await f.create(customer, await offer(mentor));
    expect((await read(customer, order.id)).access.canRead).toBe(false);
    expect((await send(customer, order.id, 'Ainda sem contratação', 0)).statusCode).toBe(403);
    await pay(customer, order);
    expect(await read(mentor, order.id)).toMatchObject({ revision: 0, unreadCount: 0, messages: [], access: { canSend: true } });
    expect((await f.call(stranger, path(order.id))).statusCode).toBe(404);
    expect((await f.call(operator, path(order.id))).statusCode).toBe(404);

    const key = randomUUID(), accepted = await Promise.all(Array.from({ length: 2 }, () =>
      send(customer, order.id, 'O objetivo é prático.', 0, key)));
    expect(accepted.map(res => res.statusCode).sort()).toEqual([200, 201]);
    const id: string = accepted[0].json().message.id;
    expect(accepted[1].json().message.id).toBe(id);
    expect((await send(customer, order.id, 'Texto diferente', 0, key)).statusCode).toBe(409);
    expect((await send(mentor, order.id, 'Outra aba antiga', 0)).statusCode).toBe(409);
    expect((await send(mentor, order.id, 'Vamos combinar o próximo passo.', 1)).statusCode).toBe(201);
    expect(await read(customer, order.id)).toMatchObject({ revision: 2, readRevision: null, unreadCount: 1 });
    const mark = (throughRevision: number) => f.call(customer, path(order.id) + '/read', 'POST', { throughRevision });
    expect((await mark(3)).statusCode).toBe(409);
    expect((await mark(2)).json()).toEqual({ revision: 2, readRevision: 2, unreadCount: 0 });
    expect((await mark(1)).json()).toEqual({ revision: 2, readRevision: 2, unreadCount: 0 });
    expect((await f.db.query(`SELECT recipient_id FROM marketplace_notification_events WHERE org_id=$1 AND source_key=$2 AND order_id=$3`,
      [customer.orgId, id, order.id])).rows).toEqual([{ recipient_id: mentor.userId }]);

    expect((await report(customer, order.id, id)).statusCode).toBe(404);
    const reportKey = randomUUID(), filed = await report(mentor, order.id, id, reportKey);
    expect(filed.statusCode, filed.body).toBe(201);
    const item = filed.json<{ report: MarketplaceOrderConversationReport }>().report;
    expect((await report(mentor, order.id, id, reportKey)).json()).toMatchObject({ replay: true, report: { id: item.id } });
    expect((await report(mentor, order.id, id)).statusCode).toBe(409);
    expect((await f.call(customer, operatorReports + '/' + item.id)).statusCode).toBe(403);
    const queue = await f.call(operator, operatorReports);
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json().reports).toContainEqual(expect.objectContaining({ id: item.id, orderId: order.id }));
    expect(queue.body).not.toContain('O objetivo é prático.');
    const detail = await f.call(operator, operatorReports + '/' + item.id);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json<OperatorMarketplaceOrderReportDetail>().context?.message).toMatchObject({ id, body: 'O objetivo é prático.' });
    expect(detail.body).not.toContain('Vamos combinar o próximo passo.');
    const decision = await f.call(operator, operatorReports + '/' + item.id + '/decisions', 'POST', {
      action: 'resolve', expectedRevision: 1, reason: 'Decisão sintética.', hideMessage: true,
    });
    expect(decision.statusCode, decision.body).toBe(200);
    expect(decision.json()).toMatchObject({ report: { status: 'resolved', reportRevision: 2 }, context: null });
    const hidden = (await read(customer, order.id)).messages.find(message => message.id === id);
    expect(hidden).toMatchObject({ body: null, contentState: 'hidden', attachment: null });
    expect((await f.db.query('SELECT outcome,reason_code FROM marketplace_moderation_access_events WHERE report_id=$1 ORDER BY id',
      [item.id])).rows).toEqual([{ outcome: 'allowed', reason_code: 'reported_context' }, { outcome: 'unavailable', reason_code: 'case_closed' }]);
    expect((await f.db.query('SELECT invalidated_at IS NOT NULL AS invalidated FROM marketplace_notification_events WHERE source_key=$1',
      [id])).rows).toEqual([{ invalidated: true }]);
  });

  async function request(customer: JourneyActor) {
    const draft = { ...newRequestDraft('human_review'), title: 'Pedido de análise sintético',
      objective: 'Praticar uma introdução.', language: 'Português' };
    const created = await f.call(customer, requests, 'POST', { clientKey: randomUUID(), draft });
    expect(created.statusCode, created.body).toBe(201);
    const own = created.json<OwnRequest>();
    const published = await f.call(customer, `${requests}/${own.id}/publish`, 'POST', {
      expectedRevision: own.revision, previewConfirmed: true,
    });
    expect(published.statusCode, published.body).toBe(200);
    return published.json<OwnRequest>();
  }

  async function terms(mentor: JourneyActor, request: OwnRequest) {
    const base = `/api/marketplace/requests/${request.id}/proposals`;
    const input = { draft: completeOffer('human_review'), expectedRequestVersion: request.published!.version, validForHours: 12 };
    const preview = await f.call(mentor, base + '/preview', 'POST', input);
    expect(preview.statusCode, preview.body).toBe(200);
    return { base, input: { ...input, policyVersion: preview.json<ProposalPreview>().policyVersion } };
  }

  async function propose(mentor: JourneyActor, request: OwnRequest) {
    const { base, input } = await terms(mentor, request);
    const result = await f.call(mentor, base, 'POST', { ...input, clientKey: randomUUID() });
    expect(result.statusCode, result.body).toBe(201);
    return result.json<{ proposal: MarketplaceProposal }>().proposal;
  }

  const select = (customer: JourneyActor, requestId: string, revision: number, proposal: MarketplaceProposal) =>
    f.call(customer, `${requests}/${requestId}/select`, 'POST', {
      clientKey: randomUUID(), expectedRequestRevision: revision, proposalId: proposal.id,
      expectedProposalRevision: proposal.revision, proposalVersion: proposal.version,
    });

  it('reusa somente a versão contratada, incluindo a moderação original, sem copiar mensagens', async () => {
    const { customer, mentor, operator, person } = await f.setup(), competitor = await person(['mentor']);
    await f.db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [competitor.orgId, competitor.userId]);
    expect((await f.save(competitor, 0, offerProfessional)).statusCode).toBe(200);
    expect((await f.submit(competitor)).statusCode).toBe(200);
    expect((await f.decide(operator, competitor, 'approve')).statusCode).toBe(200);
    const brief = await request(customer), chosen = await propose(mentor, brief), other = await propose(competitor, brief);
    const legacy = async (actor: JourneyActor, proposal: MarketplaceProposal, body: string) => {
      const result = await f.call(actor, `${proposals}/${proposal.id}/messages`, 'POST', {
        clientKey: randomUUID(), expectedProposalVersion: proposal.version, body,
      });
      expect(result.statusCode, result.body).toBe(201);
      return result.json<{ message: { id: string } }>().message;
    };
    const unrelated = await legacy(competitor, other, 'Mensagem da proposta concorrente');
    await legacy(mentor, chosen, 'Condições da versão anterior');
    const changed = await f.call(mentor, `${proposals}/${chosen.id}`, 'PUT', {
      ...(await terms(mentor, brief)).input, expectedRevision: chosen.revision,
    });
    expect(changed.statusCode, changed.body).toBe(200);
    const proposal = changed.json<{ proposal: MarketplaceProposal }>().proposal;
    const original = await legacy(mentor, proposal, 'Condições do acordo contratado');
    const selected = await select(customer, brief.id, brief.revision, proposal);
    expect(selected.statusCode, selected.body).toBe(200);
    const held = selected.json<{ requestRevision: number; selection: { id: string } }>();
    const source: CheckoutSource = { kind: 'selection', requestId: brief.id, requestRevision: held.requestRevision,
      selectionId: held.selection.id, proposalId: proposal.id, proposalVersion: proposal.version };
    const { order } = await f.create(customer, source);
    await pay(customer, order);
    expect(await read(customer, order.id)).toMatchObject({ revision: 0, unreadCount: 1,
      messages: [{ id: original.id, origin: 'proposal', proposalVersion: proposal.version, body: 'Condições do acordo contratado' }] });
    expect((await f.call(competitor, path(order.id))).statusCode).toBe(404);
    expect((await report(customer, order.id, unrelated.id)).statusCode).toBe(404);
    expect((await f.call(customer, path(order.id) + '/read', 'POST', { throughRevision: 0 })).json().unreadCount).toBe(0);

    const filed = await report(customer, order.id, original.id);
    expect(filed.statusCode, filed.body).toBe(201);
    const item = filed.json<{ report: MarketplaceOrderConversationReport }>().report;
    expect(item.origin).toBe('proposal');
    const legacyCase = '/api/backoffice/marketplace/reports/' + item.id;
    expect((await f.call(operator, legacyCase)).json<OperatorReportDetail>().context?.proposalVersion).toBe(proposal.version);
    const decision = await f.call(operator, legacyCase + '/decisions', 'POST', {
      expectedRevision: 1, action: 'resolve', hideMessage: true, reason: 'Ocultação sintética.',
    });
    expect(decision.statusCode, decision.body).toBe(200);
    expect(await read(mentor, order.id)).toMatchObject({ messages: [{ id: original.id, body: null, contentState: 'hidden' }] });
    expect((await f.call(customer, path(order.id) + '/reports')).json<ReportsPage>().reports)
      .toMatchObject([{ id: item.id, status: 'resolved' }]);
    expect((await f.db.query('SELECT count(*)::int AS count FROM marketplace_order_messages WHERE order_id=$1', [order.id])).rows)
      .toEqual([{ count: 0 }]);
    expect((await send(customer, order.id, 'Acompanhamento no pedido', 0)).statusCode).toBe(201);
    const prior = await f.call(mentor, `${proposals}/${proposal.id}/messages`);
    expect(prior.json<MessagesPage>().messages.map(message => message.body)).not.toContain('Acompanhamento no pedido');
  });

  it('referencia só o grant deste pedido e remove a referência visível ao revogar', async () => {
    const { customer, mentor } = await f.setup(), source = await offer(mentor);
    const first = await pay(customer, (await f.create(customer, source)).order);
    const second = await pay(customer, (await f.create(customer, source)).order);
    const material = `${orders}/${first.id}/materials`, recording = await f.recording(customer);
    const resource = { kind: 'recording', recordingId: recording.id };
    const preview = await f.call(customer, material + '/preview', 'POST', { resource, expectedMaterialsRevision: 0 });
    expect(preview.statusCode, preview.body).toBe(200);
    const conditions = preview.json<MaterialPreview>();
    const granted = await f.call(customer, material + '/grants', 'POST', { resource, expectedMaterialsRevision: 0,
      previewFingerprint: conditions.previewFingerprint, noticeVersion: conditions.noticeVersion, consentConfirmed: true, clientKey: randomUUID() });
    expect(granted.statusCode, granted.body).toBe(201);
    const grantId = granted.json<{ materials: MarketplaceMaterialsView }>().materials.grants[0].id;
    expect((await send(customer, second.id, 'Material de outro pedido', 0, randomUUID(), grantId)).statusCode).toBe(403);
    const messageKey = randomUUID(), message = 'Autorização específica deste pedido';
    expect((await send(customer, first.id, message, 0, messageKey, grantId)).statusCode).toBe(201);
    expect((await read(mentor, first.id)).messages).toMatchObject([{ attachment: { state: 'available', grantId, kind: 'recording' } }]);
    expect((await f.call(customer, material + '/' + grantId + '/revoke', 'POST', {
      expectedMaterialsRevision: 1, clientKey: randomUUID(),
    })).statusCode).toBe(200);
    expect((await read(mentor, first.id)).messages[0].attachment).toEqual({ state: 'unavailable' });
    expect((await send(customer, first.id, message, 0, messageKey, grantId)).json().message.attachment).toEqual({ state: 'unavailable' });
    expect((await send(customer, first.id, 'Consentimento antigo', 1, randomUUID(), grantId)).statusCode).toBe(403);
  });

  it('bloqueia a escrita sem perder leitura e impede reativar uma seleção anterior', async () => {
    const { customer, mentor } = await f.setup(), paid = await pay(customer, (await f.create(customer, await offer(mentor))).order);
    const pending = await f.selection(customer, mentor, 'human_review');
    expect((await send(customer, paid.id, 'Histórico do contrato pago', 0)).statusCode).toBe(201);
    const block = (active: boolean, expectedBlockRevision: number) => f.call(customer, path(paid.id) + '/block', 'PUT', { active, expectedBlockRevision });
    expect((await block(true, 1)).statusCode).toBe(409);
    expect((await block(true, 0)).json().access).toMatchObject({ ownBlockActive: true, ownBlockRevision: 1, canSend: false });
    expect((await read(mentor, paid.id)).messages.map(message => message.body)).toEqual(['Histórico do contrato pago']);
    expect((await send(mentor, paid.id, 'Bloqueada', 1)).statusCode).toBe(403);
    expect((await block(false, 1)).json().access).toMatchObject({ ownBlockActive: false, ownBlockRevision: 2, canSend: true });
    const stale = await f.call(customer, ownOrders + '/preview', 'POST', { source: pending.source });
    expect(stale.statusCode, stale.body).toBe(409);
    const chosen = await select(customer, pending.request.id, pending.held.requestRevision, pending.proposal);
    expect(chosen.statusCode, chosen.body).toBe(200);
    expect(chosen.json().selection).toMatchObject({ status: 'reserved', proposalId: pending.proposal.id });
    expect(chosen.json().selection.id).not.toBe(pending.held.selection.id);
    const canceled = await f.call(customer, `${orders}/${paid.id}/cancel`, 'POST', { clientKey: randomUUID(), expectedRevision: paid.revision });
    expect(canceled.statusCode, canceled.body).toBe(200);
    expect(await read(customer, paid.id)).toMatchObject({ revision: 1, access: { canRead: true, canSend: false, canReport: true } });
    expect((await send(customer, paid.id, 'Ações novas após cancelamento', 1)).statusCode).toBe(403);
  });

  it('expurga mensagens, marca de leitura e caso junto ao conteúdo da conta', async () => {
    const { customer, mentor, operator } = await f.setup(), paid = await pay(customer, (await f.create(customer, await offer(mentor))).order);
    const sent = await send(mentor, paid.id, 'Texto sintético que será removido.', 0);
    expect(sent.statusCode, sent.body).toBe(201);
    expect((await f.call(customer, path(paid.id) + '/read', 'POST', { throughRevision: 1 })).statusCode).toBe(200);
    const filed = await report(customer, paid.id, sent.json().message.id);
    expect(filed.statusCode, filed.body).toBe(201);
    const reportId = filed.json().report.id;
    expect((await f.call(operator, operatorReports + '/' + reportId)).statusCode).toBe(200);
    const scope = { orgId: mentor.orgId, userId: mentor.userId }, plan = await privacyPlan(f.db, f.storage, scope);
    await applyPrivacy(f.db, f.storage, scope, plan.fingerprint);
    expect(await read(customer, paid.id)).toMatchObject({ revision: 0, unreadCount: 0, messages: [], access: { canRead: false } });
    expect((await f.call(operator, operatorReports + '/' + reportId)).statusCode).toBe(404);
    expect((await f.db.query(`
      SELECT (SELECT count(*)::int FROM marketplace_order_messages WHERE order_id=$1) AS messages,
        (SELECT count(*)::int FROM marketplace_order_conversation_reads WHERE order_id=$1) AS reads,
        (SELECT count(*)::int FROM marketplace_moderation_access_events WHERE report_id=$2) AS audits`, [paid.id, reportId])).rows)
      .toEqual([{ messages: 0, reads: 0, audits: 0 }]);
  });

  it('limita mensagens novas, preserva o recibo de reenvio e fecha acesso no prazo', async () => {
    const { customer, mentor, operator } = await f.setup();
    const paid = await pay(customer, (await f.create(customer, await offer(mentor))).order);
    const original = randomUUID();
    for (let revision = 0; revision < 10; revision++) {
      const sent = await send(customer, paid.id, 'Mensagem dentro da cota', revision, revision === 0 ? original : randomUUID());
      expect(sent.statusCode, sent.body).toBe(201);
    }
    expect((await send(customer, paid.id, 'Excesso de mensagens', 10)).statusCode).toBe(429);
    expect((await send(customer, paid.id, 'Mensagem dentro da cota', 0, original)).json()).toMatchObject({ replay: true, revision: 10 });
    const suspended = await f.decide(operator, mentor, 'suspend');
    expect(suspended.statusCode, suspended.body).toBe(200);
    expect(await read(mentor, paid.id)).toMatchObject({ messages: [], access: { canRead: false, canSend: false } });
    expect(await read(customer, paid.id)).toMatchObject({ revision: 10, access: { canRead: true, canSend: false } });
    expect((await send(customer, paid.id, 'Mentor suspenso', 10)).statusCode).toBe(403);
    const expiration = (await f.db.query<{ content_expires_at: Date }>('SELECT content_expires_at FROM marketplace_orders WHERE id=$1',
      [paid.id])).rows[0].content_expires_at;
    fixedNow = expiration.getTime();
    expect(await read(customer, paid.id)).toMatchObject({ messages: [], access: { canRead: false, canSend: false } });
    expect((await send(customer, paid.id, 'Mensagem dentro da cota', 0, original)).statusCode).toBe(403);
  });
});
