import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import type { HTTPMethods } from 'fastify';
import { createApp } from '../server/app.js';
import type { AvulsoFunnel } from '../server/avulso-funnel.js';
import type { ServicePracticeSuggestion } from '../server/client-journey.js';
import type { MarketplaceOrder } from '../server/marketplace-order-contract.js';
import { deliverAvulsoHumanReview } from './avulso-service-fixture.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { createMarketplaceOrderFixture, orders } from './marketplace-order-fixture.js';
import { passwordHeaders } from './password-identity-fixture.js';

describe('AV16 funil e continuidade de prática', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  beforeAll(async () => { f = await createMarketplaceOrderFixture(); });
  afterAll(async () => { await f?.close(); });

  async function call<T>(actor: JourneyActor, path: string, method: HTTPMethods = 'GET', input?: object) {
    const response = await f.call(actor, path, method, input);
    expect(response.statusCode, response.body).toBeLessThan(400);
    return response.json<T>();
  }

  async function pay(customer: JourneyActor, id: string, eventId = randomUUID()) {
    const result = await call<{ order: MarketplaceOrder; replay: boolean }>(
      customer, `${orders}/${id}/simulate-payment`, 'POST', { eventId },
    );
    expect(result.order.paymentStatus).toBe('approved');
    return result;
  }

  it('agrega etapas e valores em centavos por origem, provedor e aquisição sem incluir dados pessoais', async () => {
    const { customer, mentor, operator, person } = await f.setup();
    const prepared = await f.goal(customer, 'Objetivo privado do teste de métricas.');
    const done = await call<{ onboarding: { revision: number } }>(customer, '/api/me/onboarding', 'PUT',
      { intent: 'prepare_speech', expectedRevision: prepared.onboarding.revision, complete: true });
    await call(customer, '/api/me/onboarding', 'PUT', { expectedRevision: done.onboarding.revision, complete: true });

    const observedClient = await person(['student']);
    const observedGoal = await f.goal(observedClient);
    const observed = await createApp({
      databaseUrl: f.databaseUrl, storageRoot: f.storage.root, avulsoMetricOrigin: 'observed',
    });
    try {
      const response = await observed.inject({
        method: 'PUT', url: '/api/me/onboarding', headers: passwordHeaders(observedClient, observedClient.cookie),
        payload: { intent: 'build_habit', expectedRevision: observedGoal.onboarding.revision, complete: true },
      });
      expect(response.statusCode, response.body).toBe(200);
    } finally { await observed.close(); }

    const one = await f.recording(customer), two = await f.recording(customer);
    await f.evaluation(customer, one.id, true, 'mock');
    const openaiRequest = await f.evaluation(customer, two.id, false, 'openai');
    await f.db.query('INSERT INTO evaluation_provider_calls(request_id,attempt,metadata) VALUES($1,1,$2)',
      [openaiRequest, { vendorTrace: 'PRIVATE_TRACE_SENTINEL' }]);

    const offer = await f.offer(mentor);
    const direct = (await f.create(customer, { kind: 'offer', offerId: offer.id, offerVersion: 1 })).order;
    const eventId = randomUUID();
    const directPaid = await pay(customer, direct.id, eventId);
    expect((await pay(customer, direct.id, eventId)).replay).toBe(true);
    await call(customer, `${orders}/${direct.id}/cancel`, 'POST', {
      expectedRevision: directPaid.order.revision, clientKey: randomUUID(),
    });

    const proposed = await f.selection(customer, mentor);
    const selected = (await f.create(customer, proposed.source)).order;
    await pay(customer, selected.id);

    const api = `/api/backoffice/ops/${customer.orgId}/avulso-funnel`;
    const metrics = await call<AvulsoFunnel>(operator, api);
    const find = (stage: string, origin: string, dimension: object = {}) =>
      metrics.groups.find(row => row.stage === stage && row.origin === origin &&
        Object.entries(dimension).every(([name, value]) => row[name as keyof typeof row] === value));
    expect(find('onboarding_completed', 'synthetic')).toMatchObject({ count: 1 });
    expect(find('onboarding_completed', 'observed')).toMatchObject({ count: 1 });
    expect(find('recording_saved', 'unknown')).toMatchObject({ count: 2 });
    expect(find('evaluation_completed', 'unknown', { provider: 'mock' })).toMatchObject({ count: 1 });
    expect(find('evaluation_requested', 'unknown', { provider: 'openai' })).toMatchObject({ count: 1 });
    expect(find('evaluation_completed', 'unknown', { provider: 'openai' })).toBeUndefined();
    expect(find('openai_call', 'unknown')).toMatchObject({ count: 1 });
    expect(find('request_published', 'synthetic', { acquisition: 'selection' })).toMatchObject({ count: 1 });
    expect(find('proposal_selected', 'synthetic', { acquisition: 'selection' })).toMatchObject({ count: 1 });
    expect(find('checkout_paid', 'synthetic', { acquisition: 'offer' })).toMatchObject({ count: 1 });
    expect(find('checkout_paid', 'synthetic', { acquisition: 'selection' })).toMatchObject({ count: 1 });
    expect(find('simulated_capture', 'synthetic', { acquisition: 'offer' })).toMatchObject({ count: 1, amountCents: '10000' });
    expect(find('simulated_refund', 'synthetic', { acquisition: 'offer' })).toMatchObject({ count: 1, amountCents: '-10000' });
    expect(find('simulated_capture', 'synthetic', { acquisition: 'selection' })).toMatchObject({ count: 1, amountCents: '10000' });
    expect(find('service_accepted', 'synthetic')).toBeUndefined();
    expect(metrics.actualProviderCostCents).toBeNull();
    expect(JSON.stringify(metrics)).not.toMatch(/PRIVATE_|Objetivo privado|[a-f0-9]{8}-[a-f0-9]{4}-/u);
    const partner = await f.actor('partner');
    expect((await f.call(operator, `/api/backoffice/ops/${partner.orgId}/avulso-funnel`)).statusCode).toBe(404);
    expect((await f.call(customer, api)).statusCode).toBe(403);
    expect((await f.call(operator, api + '?from=2026-11-30&through=2026-11-01')).statusCode).toBe(400);
    expect(await call<AvulsoFunnel>(operator, api + '?from=2024-02-01&through=2024-02-02')).toMatchObject({ groups: [] });
  });

  it('oferece prática contextual somente ao cliente após aceite e respeita a preferência salva', async () => {
    const { customer, mentor, operator, stranger } = await f.setup();
    const offer = await f.offer(mentor);
    const { order: created } = await f.create(customer, { kind: 'offer', offerId: offer.id, offerVersion: 1 });
    const { order } = await pay(customer, created.id);
    const path = '/api/me/practice/after-service/' + order.id;
    const suggest = () => call<{ suggestion: ServicePracticeSuggestion | null }>(customer, path);
    expect(await suggest()).toEqual({ suggestion: null });
    expect((await f.call(mentor, path)).statusCode).toBe(404);
    expect((await f.call(stranger, path)).statusCode).toBe(404);
    const { goal, onboarding } = await f.goal(customer);
    const { review, reviewPath } = await deliverAvulsoHumanReview(f, customer, mentor, order.id);
    expect(await suggest()).toEqual({ suggestion: null });
    const accept = { expectedRevision: review.revision, clientKey: randomUUID() };
    await call(customer, reviewPath + '/accept', 'POST', accept);
    await call(customer, reviewPath + '/accept', 'POST', accept);
    expect(await suggest()).toMatchObject({
      suggestion: { serviceType: 'human_review', nextAction: { kind: 'practice_goal', goalId: goal.id } },
    });
    await call(customer, '/api/me/onboarding', 'PUT', {
      expectedRevision: onboarding.revision, marketplaceSuggestions: false,
    });
    expect(await suggest()).toEqual({ suggestion: null });
    const report = await call<AvulsoFunnel>(operator, `/api/backoffice/ops/${customer.orgId}/avulso-funnel`);
    expect(report.groups.filter(row => row.stage === 'service_delivered' || row.stage === 'service_accepted'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: 'service_delivered', origin: 'synthetic', count: 1 }),
        expect.objectContaining({ stage: 'service_accepted', origin: 'synthetic', count: 1 }),
      ]));
  });
});
