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

import { addDays, type IsoDate } from "../dates.js";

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

  const picks: Pick[] = [];
  let left = quantity;
  for (const batch of usableBatches(batches, today, minShelfLifeDays)) {
    if (left === 0) break;
    const take = Math.min(left, batch.available);
    picks.push({ batchId: batch.batchId, expiresOn: batch.expiresOn, quantity: take });
    left -= take;
  }
  return { picks, shortfall: left };
}

/** How many units could be shipped today: only batches with enough shelf life left count. */
export function usableQuantity(batches: readonly Batch[], today: IsoDate, minShelfLifeDays: number): number {
  return usableBatches(batches, today, minShelfLifeDays).reduce((sum, b) => sum + b.available, 0);
}

function usableBatches(batches: readonly Batch[], today: IsoDate, minShelfLifeDays: number): Batch[] {
  if (!Number.isInteger(minShelfLifeDays) || minShelfLifeDays < 0) {
    throw new RangeError(`minShelfLifeDays must be a whole number, 0 or more, got ${minShelfLifeDays}`);
  }
  const lastAcceptableExpiry = addDays(today, minShelfLifeDays);
  return (
    batches
      .filter((b) => b.available > 0 && b.expiresOn > lastAcceptableExpiry)
      // Soonest expiry first; the batch id breaks ties so the result is always the same.
      .toSorted((a, b) => (a.expiresOn === b.expiresOn ? a.batchId - b.batchId : a.expiresOn < b.expiresOn ? -1 : 1))
  );
}
