/**
 * Splitting stock fairly when there isn't enough for every store.
 *
 * Each store gets a share in proportion to what it asked for. Shares must be whole units, so
 * everyone first gets the rounded-down share, and the few units left over go one each to the
 * stores that lost the most to rounding (the "largest remainder" method, also used to share out
 * parliament seats). When two stores lost exactly the same, the earlier request wins.
 *
 * Example: 100 units, stores asking 60, 50 and 40 (150 in total).
 *   exact shares   40.00   33.33   26.67  (= 100 x 60/150, ...)
 *   rounded down   40      33      26     = 99, 1 unit left
 *   leftover unit  -       -       +1     (26.67 lost the most to rounding)
 *   result         40      33      27     = 100
 *
 * Guarantees, all checked by tests: the shares add up to exactly what is available (or to what
 * was asked, if that is less), no store gets more than it asked for, and every store is within
 * one unit of its exact share.
 */

export interface Claim {
  /** Used to break ties: the lower id (the earlier request) wins. */
  id: number;
  requested: number;
}

/** Returns each claim's share, in the same order as `claims`. */
export function fairShares(available: number, claims: readonly Claim[]): number[] {
  if (!Number.isSafeInteger(available) || available < 0) {
    throw new RangeError(`available must be a whole number, 0 or more, got ${available}`);
  }
  const ids = new Set<number>();
  for (const claim of claims) {
    if (!Number.isSafeInteger(claim.requested) || claim.requested <= 0) {
      throw new RangeError(`requested must be a whole number above 0, got ${claim.requested}`);
    }
    if (ids.has(claim.id)) {
      throw new RangeError(`claim id ${claim.id} appears twice`);
    }
    ids.add(claim.id);
  }

  const total = claims.reduce((sum, c) => sum + c.requested, 0);
  if (total <= available) {
    return claims.map((c) => c.requested);
  }

  // available x requested can pass 2^53 for big numbers, where JavaScript numbers start
  // rounding, so this part is done with BigInt (exact whole numbers of any size).
  const a = BigInt(available);
  const t = BigInt(total);
  const parts = claims.map((claim, index) => {
    const n = a * BigInt(claim.requested);
    return { index, id: claim.id, floor: Number(n / t), remainder: n % t };
  });

  const shares = parts.map((p) => p.floor);
  let left = available - shares.reduce((sum, s) => sum + s, 0);
  const byLargestRemainder = parts.toSorted((x, y) =>
    x.remainder === y.remainder ? x.id - y.id : x.remainder > y.remainder ? -1 : 1,
  );
  for (const part of byLargestRemainder) {
    if (left === 0) break;
    shares[part.index] = part.floor + 1;
    left -= 1;
  }
  return shares;
}
