import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { assertMarketplaceMoney, marketplaceMoneySnapshot, simulateMarketplacePayment } from '../server/marketplace-payment-policy.js';
import type { MarketplaceCheckoutFixture } from '../server/marketplace-order-contract.js';

describe('AV09: política financeira demonstrativa', () => {
  it.each([[1, 0, 1], [4, 0, 4], [5, 1, 4], [15, 2, 13], [10001, 1000, 9001], [100_000_000, 10_000_000, 90_000_000]])(
    'arredonda %i centavos por half-up sem perder a soma', (gross, commission, mentor) => {
      expect(marketplaceMoneySnapshot(gross)).toMatchObject({ grossCents: gross, commissionBps: 1000,
        commissionCents: commission, mentorCents: mentor, currency: 'BRL', policyVersion: 'marketplace-payment-demo-v1' });
    });
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 100_000_001])('recusa bruto inválido %s', value => {
    expect(() => marketplaceMoneySnapshot(value)).toThrow();
  });
  it('valida a versão congelada sem recalcular por uma política nova', () => {
    const historical = { ...marketplaceMoneySnapshot(100), policyVersion: 'historical-fixture', commissionBps: 500, commissionCents: 5, mentorCents: 95 };
    expect(() => assertMarketplaceMoney(historical)).not.toThrow();
    expect(() => assertMarketplaceMoney({ ...historical, commissionCents: 6, mentorCents: 94 })).toThrow();
    expect(() => assertMarketplaceMoney({ ...historical, mentorCents: 96 })).toThrow();
  });
  it('resolve o resultado somente no adaptador servidor e fornece IDs imutáveis', async () => {
    const input = { orgId: randomUUID(), orderId: randomUUID(), eventId: randomUUID() };
    expect(await simulateMarketplacePayment(input)).toBe('approved');
    for (const value of ['pending', 'approved', 'declined', 'cancelled'] as const) {
      expect(await simulateMarketplacePayment(input, received => {
        expect(received).toEqual(input); expect(Object.isFrozen(received)).toBe(true); return value;
      })).toBe(value);
    }
    const invalid = (() => 'arbitrary-status') as unknown as MarketplaceCheckoutFixture['paymentOutcome'];
    await expect(simulateMarketplacePayment(input, invalid)).rejects.toThrow('resultado inválido');
  });
});
