import type { MoneySnapshot, MarketplaceCheckoutFixture, MarketplacePaymentInput, MarketplacePaymentOutcome } from './marketplace-order-contract.js';

export const MARKETPLACE_PAYMENT_POLICY_VERSION = 'marketplace-payment-demo-v1' as const;
export const MARKETPLACE_COMMISSION_BPS = 1000;
const maximumGrossCents = 100_000_000;

/** Integer half-up: no floating-point percentage is ever persisted in the ledger. */
export function marketplaceMoneySnapshot(grossCents: number): MoneySnapshot {
  if (!Number.isSafeInteger(grossCents) || grossCents < 1 || grossCents > maximumGrossCents) {
    throw new Error('O valor do serviço deve ser informado em centavos válidos.');
  }
  const commissionCents = Number((BigInt(grossCents) * BigInt(MARKETPLACE_COMMISSION_BPS) + 5000n) / 10000n);
  return { currency: 'BRL', grossCents, commissionBps: MARKETPLACE_COMMISSION_BPS,
    commissionCents, mentorCents: grossCents - commissionCents, policyVersion: MARKETPLACE_PAYMENT_POLICY_VERSION };
}

/** Validate the frozen snapshot without substituting the current pricing policy. */
export function assertMarketplaceMoney(money: MoneySnapshot): void {
  if (money.currency !== 'BRL' || !Number.isSafeInteger(money.grossCents) || money.grossCents < 1
    || money.grossCents > maximumGrossCents || !Number.isSafeInteger(money.commissionBps)
    || money.commissionBps < 0 || money.commissionBps > 10000 || !Number.isSafeInteger(money.commissionCents)
    || !Number.isSafeInteger(money.mentorCents) || money.commissionCents < 0 || money.mentorCents < 0
    || money.grossCents !== money.commissionCents + money.mentorCents || !money.policyVersion
    || money.commissionCents !== Number((BigInt(money.grossCents) * BigInt(money.commissionBps) + 5000n) / 10000n)) {
    throw new Error('O comprovante financeiro do serviço está inconsistente.');
  }
}

/** The outcome comes from server code, never from HTTP fields or organization settings. */
export async function simulateMarketplacePayment(input: MarketplacePaymentInput,
  outcome?: MarketplaceCheckoutFixture['paymentOutcome']): Promise<MarketplacePaymentOutcome> {
  const result = outcome ? await outcome(Object.freeze({ ...input })) : 'approved';
  if (!['pending', 'approved', 'declined', 'cancelled'].includes(result)) {
    throw new Error('O simulador de pagamento retornou um resultado inválido.');
  }
  return result;
}
