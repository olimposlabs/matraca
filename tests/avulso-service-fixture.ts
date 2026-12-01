import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { HTTPMethods } from 'fastify';
import { newHumanReviewDraft, type HumanReviewView } from '../server/marketplace-human-review-contract.js';
import type { JourneyActor } from './client-journey-fixture.js';
import type { createMarketplaceOrderFixture } from './marketplace-order-fixture.js';

type Fixture = Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;

export async function deliverAvulsoHumanReview(fixture: Fixture, customer: JourneyActor, mentor: JourneyActor, orderId: string) {
  async function call<T>(actor: JourneyActor, path: string, method: HTTPMethods, payload: object) {
    const response = await fixture.call(actor, path, method, payload);
    assert.ok(response.statusCode < 400, `${method} ${path} devolveu ${response.statusCode}`);
    return response.json<T>();
  }
  const path = '/api/marketplace/orders/' + orderId;
  const { id } = await fixture.recording(customer);
  const resource = { kind: 'recording', recordingId: id };
  const input = { resource, expectedMaterialsRevision: 0 };
  const pre = await call<{ previewFingerprint: string; noticeVersion: string }>(customer, path + '/materials/preview', 'POST', input);
  const { materials } = await call<{ materials: { grants: { id: string }[] } }>(customer, path + '/materials/grants', 'POST', {
    ...input, previewFingerprint: pre.previewFingerprint, noticeVersion: pre.noticeVersion,
    consentConfirmed: true, clientKey: randomUUID(),
  });
  const reviewPath = path + '/human-review';
  const { review: started } = await call<{ review: HumanReviewView }>(mentor, reviewPath + '/start', 'POST', {
    grantId: materials.grants[0].id, expectedRevision: 0, clientKey: randomUUID(),
  });
  assert.ok(started.context);
  const document = newHumanReviewDraft(started.context);
  document.summary = 'Devolutiva do exercício sintético.';
  document.practicePlan = ['Faça uma pausa curta depois da primeira ideia.'];
  for (const point of document.observations) {
    const visible = started.context.criteria.find(criterion => criterion.id === point.criterionId)?.observable;
    point.level = visible ? 3 : null;
    point.rationale = 'O trecho de demonstração permite revisar este critério.';
    point.recommendation = 'Repita a frase variando a cadência.';
  }
  const { review: saved } = await call<{ review: HumanReviewView }>(mentor, reviewPath + '/draft', 'PUT', {
    expectedRevision: started.revision, document, clientKey: randomUUID(),
  });
  const { review } = await call<{ review: HumanReviewView }>(mentor, reviewPath + '/submit', 'POST', {
    expectedRevision: saved.revision, clientKey: randomUUID(),
  });
  return { review, reviewPath, recordingId: id };
}
