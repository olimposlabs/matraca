import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';
import type { MaterialCommandResult, MaterialPreview } from '../server/marketplace-material-contract.js';
import { createMarketplaceOrderFixture, orders } from './marketplace-order-fixture.js';

let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
beforeEach(async () => { f = await createMarketplaceOrderFixture({ services: ['human_review'] }); });
afterEach(async () => { await f?.close(); });

async function sharedOrder() {
  const { customer, mentor } = await f.setup();
  const offer = await f.offer(mentor);
  const { order } = await f.create(customer, { kind: 'offer', offerId: offer.id, offerVersion: offer.published!.version });
  const paid = await f.call(customer, `${orders}/${order.id}/simulate-payment`, 'POST', { eventId: randomUUID() });
  expect(paid.statusCode).toBe(200);
  const recording = await f.recording(customer);
  const path = `${orders}/${order.id}/materials`;
  const input = { resource: { kind: 'recording' as const, recordingId: recording.id }, expectedMaterialsRevision: 0 };
  const previewResponse = await f.call(customer, `${path}/preview`, 'POST', input);
  expect(previewResponse.statusCode).toBe(200);
  const preview = previewResponse.json<MaterialPreview>();
  expect(preview.available).toBe(true);
  const allowed = await f.call(customer, `${path}/grants`, 'POST', { ...input, previewFingerprint: preview.previewFingerprint,
    noticeVersion: preview.noticeVersion, clientKey: randomUUID(), consentConfirmed: true });
  expect(allowed.statusCode).toBe(201);
  const { id: grantId } = allowed.json<MaterialCommandResult>().materials.grants.find(grant => grant.kind === 'recording')!;
  return { customer, mentor, order, recording, path, grantId };
}

it('expurgo do mentor encerra seu consentimento e preserva o arquivo do cliente', async () => {
  const data = await sharedOrder();
  const scope = { orgId: data.mentor.orgId, userId: data.mentor.userId };
  const plan = await privacyPlan(f.db, f.storage, scope);
  expect(plan.marketplace.materialOrders).toBe(1);
  await applyPrivacy(f.db, f.storage, scope, plan.fingerprint);
  expect((await stat(f.storage.path(data.recording.key))).size).toBe(15);
  expect((await f.db.query('SELECT 1 FROM marketplace_material_grants WHERE order_id=$1', [data.order.id])).rowCount).toBe(0);
  expect((await f.call(data.mentor, `${data.path}/${data.grantId}/media`)).statusCode).toBe(401);
  expect((await f.call(data.customer, `${orders}/${data.order.id}`)).json().order)
    .toMatchObject({ status: 'cancelled', paymentStatus: 'refunded', document: null });
});

it('marca a lease ativa antes da exclusão do cliente e só remove o arquivo depois que ela fecha', async () => {
  const data = await sharedOrder();
  const leaseId = randomUUID();
  await f.db.query(`INSERT INTO marketplace_material_read_leases
    (id,org_id,order_id,grant_id,recording_id,actor_org_id,actor_user_id,lease_until,hard_expires_at)
    VALUES($1,$2,$3,$4,$5,$2,$6,clock_timestamp()+interval '4 seconds',clock_timestamp()+interval '8 seconds')`,
  [leaseId, data.customer.orgId, data.order.id, data.grantId, data.recording.id, data.mentor.userId]);
  const scope = { orgId: data.customer.orgId, userId: data.customer.userId };
  const plan = await privacyPlan(f.db, f.storage, scope);
  const operation = applyPrivacy(f.db, f.storage, scope, plan.fingerprint);
  try {
    await expect.poll(async () => {
      const row = (await f.db.query<{ cancelled_at: Date | null }>(
        'SELECT cancelled_at FROM marketplace_material_read_leases WHERE id=$1', [leaseId])).rows[0];
      return !!row?.cancelled_at;
    }).toBe(true);
    expect((await stat(f.storage.path(data.recording.key))).size).toBe(15);
    const denied = await f.call(data.mentor, `${data.path}/${data.grantId}/media`, 'HEAD');
    expect([403, 404]).toContain(denied.statusCode);
  } finally {
    await f.db.query('UPDATE marketplace_material_read_leases SET closed_at=clock_timestamp() WHERE id=$1', [leaseId]);
    await operation;
  }
  await expect(stat(f.storage.path(data.recording.key))).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await f.db.query('SELECT 1 FROM marketplace_material_read_leases WHERE id=$1', [leaseId])).rowCount).toBe(0);
  expect((await f.call(data.mentor, `${orders}/${data.order.id}`)).json().order)
    .toMatchObject({ status: 'cancelled', paymentStatus: 'refunded', document: null });
});
