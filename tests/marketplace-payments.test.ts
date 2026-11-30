import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConversationFixture } from './marketplace-conversation-fixture.js';
import { marketplaceMoneySnapshot, simulateMarketplacePayment } from '../server/marketplace-payment-policy.js';
import { settleMarketplacePayment, type PaymentCommand } from '../server/marketplace-payments.js';
import type { OrderStatus, MarketplacePaymentOutcome } from '../server/marketplace-order-contract.js';

describe('AV09: pagamentos e razão simulado atômicos', () => {
  let f: Awaited<ReturnType<typeof createConversationFixture>>;
  beforeAll(async () => { f = await createConversationFixture(); });
  afterAll(async () => { await f?.close(); });

  async function order(gross = 10005) {
    const negotiation = await f.negotiation(), selectionId = await f.reserve(negotiation), id = randomUUID();
    const money = marketplaceMoneySnapshot(gross), orgId = f.customer.orgId;
    await f.db.transaction(async client => {
      await client.query(`INSERT INTO marketplace_orders(id,org_id,client_id,mentor_id,service_type,source_kind,
        request_id,request_version,proposal_id,proposal_version,selection_id,currency,gross_cents,commission_bps,commission_cents,mentor_cents,
        policy_version,client_key,fingerprint,checkout_expires_at,content_expires_at)
        VALUES($1,$2,$3,$4,'human_review','selection',$5,1,$6,1,$7,$8,$9,$10,$11,$12,$13,$14,$15,now()+interval '15 minutes',now()+interval '365 days')`,
      [id, orgId, f.customer.userId, f.mentor.userId, negotiation.requestId, negotiation.proposalId, selectionId,
        money.currency, money.grossCents, money.commissionBps, money.commissionCents, money.mentorCents, money.policyVersion, randomUUID(), 'a'.repeat(64)]);
      await client.query('INSERT INTO marketplace_payments(org_id,order_id) VALUES($1,$2)', [orgId, id]);
    });
    return { orgId, orderId: id, money, actor: { orgId, userId: f.customer.userId } };
  }
  type Target = Awaited<ReturnType<typeof order>>;
  async function apply(target: Target, outcome: MarketplacePaymentOutcome | 'cancel_order', options: {
    eventId?: string; admitted?: boolean; failAfterSettlement?: boolean; actor?: PaymentCommand['actor'];
    admission?: () => Promise<boolean>;
  } = {}) {
    return f.db.transaction(async client => {
      const row = (await client.query<{ status: OrderStatus }>('SELECT status FROM marketplace_orders WHERE org_id=$1 AND id=$2 FOR UPDATE',
        [target.orgId, target.orderId])).rows[0];
      const command: PaymentCommand = { ...target, actor: options.actor === undefined ? target.actor : options.actor,
        eventId: options.eventId ?? randomUUID(), orderStatus: row.status,
        action: outcome === 'cancel_order' ? 'cancel_order' : 'simulate', ...(outcome === 'cancel_order' ? {} : { outcome }) };
      const result = await settleMarketplacePayment(client, command, options.admission ?? (async () => options.admitted !== false));
      if (result.effect === 'activate') {
        await client.query(`UPDATE marketplace_orders SET status='awaiting_inputs',revision=revision+1,contracted_at=clock_timestamp(),updated_at=clock_timestamp()
          WHERE org_id=$1 AND id=$2`, [target.orgId, target.orderId]);
      } else if ((result.effect === 'cancel' || result.effect === 'reverse') && row.status !== 'cancelled') {
        await client.query(`UPDATE marketplace_orders SET status='cancelled',revision=revision+1,cancelled_at=clock_timestamp(),updated_at=clock_timestamp(),
          cancellation_reason='client_cancelled' WHERE org_id=$1 AND id=$2`, [target.orgId, target.orderId]);
      }
      if (options.failAfterSettlement) throw new Error('Falha sintética após liquidação');
      return result;
    });
  }
  const entries = async (target: Target) => (await f.db.query(`SELECT id,kind,gross_delta_cents AS gross,commission_delta_cents AS commission,
    mentor_delta_cents AS mentor,reverses_entry_id FROM marketplace_money_entries WHERE org_id=$1 AND order_id=$2 ORDER BY created_at,id`,
  [target.orgId, target.orderId])).rows;
  const countEvents = async (target: Target) => (await f.db.query<{ total: number }>(
    'SELECT count(*)::int total FROM marketplace_payment_events WHERE org_id=$1 AND order_id=$2', [target.orgId, target.orderId])).rows[0].total;

  it('pending não gera benefício; aprovação captura uma vez e replay preserva o evento original', async () => {
    const target = await order(), pendingId = randomUUID();
    const pending = await apply(target, 'pending', { eventId: pendingId });
    expect(pending).toMatchObject({ effect: 'none', replay: false, payment: { status: 'pending', revision: 1 } });
    expect(await entries(target)).toEqual([]);
    const replayPending = await apply(target, 'approved', { eventId: pendingId });
    expect(replayPending).toMatchObject({ effect: 'none', replay: true, event: { outcome: 'pending', resultPaymentStatus: 'pending' } });
    const approvedId = randomUUID(), paid = await apply(target, 'approved', { eventId: approvedId });
    expect(paid).toMatchObject({ effect: 'activate', payment: { status: 'approved', revision: 2 } });
    expect(await apply(target, 'approved', { eventId: approvedId })).toMatchObject({ effect: 'none', replay: true });
    expect(await entries(target)).toMatchObject([{ kind: 'capture', gross: 10005, commission: 1001, mentor: 9004 }]);
    expect(await countEvents(target)).toBe(2);
  });
  it.each(['declined', 'cancelled'] as const)('%s é terminal e aprovação tardia captura e reverte sem reativar', async outcome => {
    const target = await order();
    expect(await apply(target, outcome)).toMatchObject({ effect: 'cancel', payment: { status: outcome } });
    const late = await apply(target, 'approved');
    expect(late).toMatchObject({ effect: 'reverse', payment: { status: 'refunded', revision: 3 }, event: { disposition: 'compensated_late_approval' } });
    const ledger = await entries(target);
    expect(ledger).toHaveLength(2);
    expect(ledger[1]).toMatchObject({ kind: 'full_refund', gross: -10005, commission: -1001, mentor: -9004, reverses_entry_id: ledger[0].id });
    expect((await f.db.query('SELECT status FROM marketplace_orders WHERE id=$1', [target.orderId])).rows[0].status).toBe('cancelled');
    expect(await apply(target, 'approved')).toMatchObject({ effect: 'none', event: { disposition: 'ignored_terminal' } });
    expect(await entries(target)).toHaveLength(2);
  });
  it('cancelamento pago estorna os valores congelados e nunca usa a política atual', async () => {
    const target = await order(15);
    await apply(target, 'approved');
    const refunded = await apply(target, 'cancel_order');
    expect(refunded).toMatchObject({ effect: 'reverse', payment: { status: 'refunded' }, event: { action: 'cancel_order', outcome: null } });
    expect(await entries(target)).toMatchObject([{ gross: 15, commission: 2, mentor: 13 }, { gross: -15, commission: -2, mentor: -13 }]);
    expect(await apply(target, 'cancel_order')).toMatchObject({ effect: 'none', event: { disposition: 'ignored_terminal' } });
  });
  it('aprovação inadmissível compensa na mesma transação; pendência inadmissível encerra sem dinheiro', async () => {
    const late = await order(), pending = await order();
    expect(await apply(late, 'approved', { admitted: false })).toMatchObject({ effect: 'reverse', payment: { status: 'refunded', revision: 2 } });
    expect((await entries(late)).reduce((sum, row) => sum + Number(row.gross), 0)).toBe(0);
    expect(await apply(pending, 'pending', { admitted: false })).toMatchObject({ effect: 'cancel', payment: { status: 'cancelled' } });
    expect(await entries(pending)).toEqual([]);
  });
  it('eventos regressivos após aprovação não retiram benefício nem duplicam captura', async () => {
    const target = await order(); await apply(target, 'approved');
    for (const outcome of ['pending', 'declined', 'cancelled'] as const) {
      expect(await apply(target, outcome)).toMatchObject({ effect: 'none', payment: { status: 'approved', revision: 2 }, event: { disposition: 'ignored_regression' } });
    }
    expect(await entries(target)).toHaveLength(1);
  });
  it('rollback após liquidação desfaz evento, captura e alteração do pedido', async () => {
    const target = await order(), eventId = randomUUID();
    await expect(apply(target, 'approved', { eventId, failAfterSettlement: true })).rejects.toThrow('Falha sintética');
    expect(await countEvents(target)).toBe(0); expect(await entries(target)).toEqual([]);
    expect(await apply(target, 'approved', { eventId })).toMatchObject({ effect: 'activate', replay: false });
  });
  it('reutilizar chave com outra ação, ator ou pedido falha sem efeito', async () => {
    const a = await order(), b = await order(), eventId = randomUUID();
    await apply(a, 'pending', { eventId });
    await expect(apply(a, 'cancel_order', { eventId })).rejects.toMatchObject({ statusCode: 409 });
    await expect(apply(a, 'pending', { eventId, actor: { orgId: f.mentor.orgId, userId: f.mentor.userId } })).rejects.toMatchObject({ statusCode: 409 });
    await expect(apply(b, 'approved', { eventId })).rejects.toMatchObject({ statusCode: 409 });
    expect(await entries(b)).toEqual([]); expect(await countEvents(b)).toBe(0);
  });
  it('duas aprovações concorrentes e dois cancelamentos produzem uma captura e um estorno', async () => {
    const target = await order(), eventId = randomUUID();
    const paid = await Promise.all([apply(target, 'approved', { eventId }), apply(target, 'approved', { eventId })]);
    expect(paid.filter(value => value.effect === 'activate')).toHaveLength(1);
    expect(paid.filter(value => value.replay)).toHaveLength(1);
    const cancelled = await Promise.all([apply(target, 'cancel_order'), apply(target, 'cancel_order')]);
    expect(cancelled.filter(value => value.effect === 'reverse')).toHaveLength(1);
    expect(await entries(target)).toHaveLength(2);
  });
  it('colisão concorrente de eventId entre pedidos captura somente o vencedor', async () => {
    const first = await order(), second = await order(), eventId = randomUUID();
    const results = await Promise.allSettled([apply(first, 'approved', { eventId }), apply(second, 'approved', { eventId })]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    const ledgers = await Promise.all([entries(first), entries(second)]);
    expect(ledgers.flat()).toHaveLength(1);
    expect((await f.db.query('SELECT status FROM marketplace_payments WHERE order_id=ANY($1::uuid[]) ORDER BY status',
      [[first.orderId, second.orderId]])).rows).toEqual([{ status: 'approved' }, { status: 'pending' }]);
  });
  it('resultado do adaptador em voo após cancelamento é compensado sem ressuscitar o pedido', async () => {
    const target = await order(), eventId = randomUUID();
    let complete!: (value: MarketplacePaymentOutcome) => void;
    const delayed = simulateMarketplacePayment({ ...target, eventId }, () => new Promise(resolve => { complete = resolve; }));
    expect(await apply(target, 'cancel_order')).toMatchObject({ effect: 'cancel' });
    complete('approved');
    expect(await apply(target, await delayed, { eventId })).toMatchObject({ effect: 'reverse', payment: { status: 'refunded' } });
  });
  it('admissibilidade é verificada depois da espera na chave de evento', async () => {
    const target = await order(), eventId = randomUUID(), blocker = await f.db.pool.connect();
    let admitted = true, checked = false;
    await blocker.query('BEGIN');
    const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,52))', [`${target.orgId}:${eventId}`]);
    const pending = apply(target, 'approved', { eventId, admission: async () => { checked = true; return admitted; } });
    try {
      for (let i = 0; i < 100; i++) {
        const waiting = (await f.db.query<{ total: number }>(`SELECT count(*)::int total FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event='advisory' AND $1=ANY(pg_blocking_pids(pid))`, [blockerPid])).rows[0].total;
        if (waiting > 0) break;
        if (i === 99) throw new Error('O evento não aguardou o lock esperado.');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(checked).toBe(false); admitted = false;
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    expect(await pending).toMatchObject({ effect: 'reverse', payment: { status: 'refunded' } });
  });
  it('banco protege fatos append-only e valores congelados', async () => {
    const target = await order(); await apply(target, 'approved');
    const ledger = await entries(target);
    await expect(f.db.query('UPDATE marketplace_money_entries SET gross_delta_cents=gross_delta_cents+1 WHERE id=$1', [ledger[0].id])).rejects.toMatchObject({ code: '23514' });
    await expect(f.db.query('DELETE FROM marketplace_payment_events WHERE org_id=$1 AND order_id=$2', [target.orgId, target.orderId])).rejects.toMatchObject({ code: '23514' });
    const other = await order();
    await expect(apply({ ...other, money: marketplaceMoneySnapshot(5) }, 'approved')).rejects.toMatchObject({ code: '23514' });
    expect(await entries(other)).toEqual([]); expect(await countEvents(other)).toBe(0);
  });
});
