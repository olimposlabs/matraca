import { z } from 'zod';
import { offerDateSchema } from './mentor-offer-schema.js';

const revision = z.number().int().min(0).max(2_147_483_647);
const date = offerDateSchema;
const windowFields = {
  startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(1).max(1440),
};
const windowSchema = z.object(windowFields).strict().refine(window => window.startMinute < window.endMinute);
const weeklyWindowSchema = z.object({ ...windowFields, weekday: z.number().int().min(1).max(7) }).strict()
  .refine(window => window.startMinute < window.endMinute);
const calendarFields = {
  timeZone: z.string().trim().max(80).regex(/^(?:UTC|[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)+)$/u),
  weekly: z.array(weeklyWindowSchema).max(96),
  exceptions: z.array(z.object({ date, windows: z.array(windowSchema).max(96) }).strict()).max(366),
  minNoticeMinutes: z.number().int().min(0).max(365 * 1440),
  bufferBeforeMinutes: z.number().int().min(0).max(1440),
  bufferAfterMinutes: z.number().int().min(0).max(1440),
};

function overlaps(windows: { startMinute: number; endMinute: number }[]) {
  const ordered = [...windows].sort((a, b) => a.startMinute - b.startMinute);
  return ordered.some((window, index) => index > 0 && ordered[index - 1].endMinute > window.startMinute);
}

export const marketplaceCalendarDraftSchema = z.object(calendarFields).strict().superRefine((draft, context) => {
  if (Array.from({ length: 7 }, (_, index) => index + 1).some(weekday =>
    overlaps(draft.weekly.filter(window => window.weekday === weekday)))) {
    context.addIssue({ code: 'custom', path: ['weekly'], message: 'As faixas recorrentes de cada dia devem ser distintas.' });
  }
  if (new Set(draft.exceptions.map(exception => exception.date)).size !== draft.exceptions.length
    || draft.exceptions.some(exception => overlaps(exception.windows))) {
    context.addIssue({ code: 'custom', path: ['exceptions'], message: 'Use uma exceção por data e faixas distintas.' });
  }
});
export const marketplaceCalendarSaveSchema = marketplaceCalendarDraftSchema.safeExtend({ expectedRevision: revision });
export const marketplaceSlotSearchSchema = z.object({
  from: date.optional(),
  days: z.coerce.number().int().min(1).max(14).optional(),
}).strict();
export const marketplaceBookingStartsAtSchema = z.iso.datetime({ offset: true }).refine(value => {
  const year = new Date(value).getUTCFullYear();
  return year >= 1 && year <= 9999;
}).transform(value => new Date(value).toISOString());
export const marketplaceRescheduleSchema = z.object({
  expectedBookingId: z.uuid(), startsAt: marketplaceBookingStartsAtSchema, clientKey: z.uuid(),
}).strict();
export const marketplaceRescheduleDecisionSchema = z.object({ clientKey: z.uuid() }).strict();

export type MarketplaceCalendarDraft = z.infer<typeof marketplaceCalendarDraftSchema>;
export interface MarketplaceCalendarView extends MarketplaceCalendarDraft { revision: number }

export type MarketplaceSlotSearch = z.infer<typeof marketplaceSlotSearchSchema>;
export interface MarketplaceSlot { startsAt: string; endsAt: string; timeZone: string }
export interface MarketplaceSlotsView {
  timeZone: string;
  from: string;
  days: number;
  serverNow: string;
  slots: MarketplaceSlot[];
}

export type MarketplaceBookingStatus = 'held' | 'confirmed' | 'released' | 'superseded' | 'expired';
export interface MarketplaceBooking extends MarketplaceSlot {
  id: string;
  revision: number;
  status: MarketplaceBookingStatus;
  holdExpiresAt: string | null;
  meetingNumber: number;
}

export interface MarketplaceReschedule extends MarketplaceSlot {
  id: string;
  expiresAt: string;
  proposedBy: 'client' | 'mentor';
  canAccept: boolean;
  canDecline: boolean;
}

export interface MarketplaceBookingView {
  booking: MarketplaceBooking | null;
  pendingReschedule: MarketplaceReschedule | null;
  canPropose: boolean;
  serverNow: string;
}

export class MarketplaceCalendarError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 404 | 409, message: string) { super(message); }
}
