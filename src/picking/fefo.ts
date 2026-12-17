/**
 * FEFO picking: "first expired, first out".
 *
 * Cosmetics have expiry dates, so the warehouse ships the batch that expires soonest, not the one
 * that arrived first. A batch that expires too soon is not shipped at all: a store can't sell a
 * lipstick that expires next month, so every batch must still have a minimum shelf life left on
 * the day it leaves the warehouse.
 *
 * This file is plain TypeScript with no database, so the rules can be tested on their own
 * (like a plain PHP class in a Laravel app/Services folder).
 */

/** Dates are ISO strings like "2027-06-30"; they compare correctly as text. */
export type IsoDate = string;

export interface Batch {
  batchId: number;
  expiresOn: IsoDate;
  /** Units of this batch still in the warehouse and not promised to anyone. */
  available: number;
}

export interface Pick {
  batchId: number;
  expiresOn: IsoDate;
  quantity: number;
}

export interface PickResult {
  picks: Pick[];
  /** How many units could not be picked. 0 when the request was filled completely. */
  shortfall: number;
}

/**
 * Chooses which batches to take `quantity` units from.
 *
 * @param today            the day the stock leaves the warehouse
 * @param minShelfLifeDays a batch must still be good for at least this many days after `today`
 */
export function pickFefo(batches: readonly Batch[], quantity: number, today: IsoDate, minShelfLifeDays: number): PickResult {
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new RangeError(`quantity must be a whole number above 0, got ${quantity}`);
  }
  if (!Number.isInteger(minShelfLifeDays) || minShelfLifeDays < 0) {
    throw new RangeError(`minShelfLifeDays must be a whole number, 0 or more, got ${minShelfLifeDays}`);
  }

  const lastAcceptableExpiry = addDays(today, minShelfLifeDays);
  const usable = batches
    .filter((b) => b.available > 0 && b.expiresOn > lastAcceptableExpiry)
    // Soonest expiry first; the batch id breaks ties so the result is always the same.
    .toSorted((a, b) => (a.expiresOn === b.expiresOn ? a.batchId - b.batchId : a.expiresOn < b.expiresOn ? -1 : 1));

  const picks: Pick[] = [];
  let left = quantity;
  for (const batch of usable) {
    if (left === 0) break;
    const take = Math.min(left, batch.available);
    picks.push({ batchId: batch.batchId, expiresOn: batch.expiresOn, quantity: take });
    left -= take;
  }
  return { picks, shortfall: left };
}

/** Adds days to an ISO date, in UTC so a time-zone change can never shift the day. */
export function addDays(date: IsoDate, days: number): IsoDate {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) {
    throw new RangeError(`not a valid date: ${date}`);
  }
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
