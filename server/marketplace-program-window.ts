import type { PoolClient } from 'pg';
import type { MarketplaceSlot } from './marketplace-calendar-contract.js';

export interface MarketplaceProgramWindow {
  startsAt: string;
  endsAt: string;
  responseClosesAt: string;
  timeZone: string;
}

export async function readMarketplaceProgramWindowTx(
  db: PoolClient,
  slot: Pick<MarketplaceSlot, 'startsAt' | 'timeZone'>,
  details: { durationWeeks: number; responseBusinessDays: number },
): Promise<MarketplaceProgramWindow> {
  const { rows: [window] } = await db.query<{ activity_end: Date; response_close: Date }>(`
    SELECT activity_end, marketplace_program_business_due(activity_end, $3, $4) AS response_close
    FROM (SELECT $1::timestamptz + make_interval(hours => $2::integer * 168) AS activity_end) bounds`,
  [slot.startsAt, details.durationWeeks, slot.timeZone, details.responseBusinessDays]);
  return {
    startsAt: slot.startsAt, endsAt: window.activity_end.toISOString(),
    responseClosesAt: window.response_close.toISOString(), timeZone: slot.timeZone,
  };
}
