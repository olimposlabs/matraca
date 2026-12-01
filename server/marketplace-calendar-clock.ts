import type { PoolClient } from 'pg';

export type MarketplaceCalendarClock = (client: PoolClient) => Promise<Date>;
export type MarketplaceClockFixture = Readonly<{ offsetMs: (databaseNow: Date) => number }>;

declare module 'fastify' {
  interface FastifyInstance {
    marketplaceCalendarClock: MarketplaceCalendarClock;
  }
}

/** Only isolated application fixtures can shift the database clock used by marketplace scheduling. */
export function createMarketplaceCalendarClock(fixture?: MarketplaceClockFixture): MarketplaceCalendarClock {
  return async (client) => {
    const { now } = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0];
    if (!fixture) return now;
    const shifted = new Date(now.getTime() + fixture.offsetMs(now));
    if (!Number.isFinite(shifted.getTime())) throw new Error('O relógio de teste da agenda é inválido.');
    return shifted;
  };
}
