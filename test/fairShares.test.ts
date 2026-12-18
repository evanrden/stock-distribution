import { describe, expect, it } from "vitest";
import { type Claim, fairShares } from "../src/allocation/fairShares.js";

const claims = (...requested: number[]): Claim[] => requested.map((r, i) => ({ id: i + 1, requested: r }));

describe("fairShares", () => {
  it("gives everyone everything when there is enough", () => {
    expect(fairShares(200, claims(60, 50, 40))).toEqual([60, 50, 40]);
    expect(fairShares(150, claims(60, 50, 40))).toEqual([60, 50, 40]);
  });

  it("splits in proportion when there isn't: 100 units for 60/50/40 is 40/33/27", () => {
    expect(fairShares(100, claims(60, 50, 40))).toEqual([40, 33, 27]);
  });

  it("gives nothing when nothing is available", () => {
    expect(fairShares(0, claims(5, 3))).toEqual([0, 0]);
  });

  it("breaks an exact tie in favour of the earlier request (lower id), wherever it is in the list", () => {
    // 2 units, three stores asking 1 each: all three lost exactly 2/3 to rounding.
    expect(fairShares(2, claims(1, 1, 1))).toEqual([1, 1, 0]);
    const reversed: Claim[] = [
      { id: 30, requested: 1 },
      { id: 20, requested: 1 },
      { id: 10, requested: 1 },
    ];
    expect(fairShares(2, reversed)).toEqual([0, 1, 1]);
  });

  it("handles a big store next to a tiny one", () => {
    // Exact shares 9.90 and 0.10: the big store lost more to rounding (0.90), so it gets the spare unit.
    expect(fairShares(10, claims(100, 1))).toEqual([10, 0]);
    // Exact shares 10.89 and 0.11: the same again.
    expect(fairShares(11, claims(100, 1))).toEqual([11, 0]);
    // 2 units for stores asking 3 and 1: exact shares 1.5 and 0.5, both lose exactly 0.5,
    // so the earlier request (lower id) gets the spare unit, big or small.
    expect(fairShares(2, claims(3, 1))).toEqual([2, 0]);
    expect(
      fairShares(2, [
        { id: 2, requested: 3 },
        { id: 1, requested: 1 },
      ]),
    ).toEqual([1, 1]);
  });

  it("stays exact for numbers where plain JavaScript maths would round", () => {
    // 9,000,000,000 x 3,000,000 is far past 2^53.
    const shares = fairShares(9_000_000_000, claims(3_000_000_000, 3_000_000_001, 6_000_000_000));
    expect(shares.reduce((s, x) => s + x, 0)).toBe(9_000_000_000);
  });

  it("always adds up, never gives more than asked, and is within one unit of the exact share", () => {
    let seed = 42;
    const random = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31; // fixed seed: the same "random" cases every run
      return 1 + (seed % max);
    };
    for (let round = 0; round < 2000; round++) {
      const requested = Array.from({ length: random(8) }, () => random(500));
      const total = requested.reduce((s, x) => s + x, 0);
      const available = random(total + 200) - 1;
      const shares = fairShares(available, claims(...requested));

      expect(shares.reduce((s, x) => s + x, 0)).toBe(Math.min(available, total));
      shares.forEach((share, i) => {
        const asked = requested[i]!;
        expect(share).toBeGreaterThanOrEqual(0);
        expect(share).toBeLessThanOrEqual(asked);
        if (available < total) {
          expect(Math.abs(share - (available * asked) / total)).toBeLessThan(1);
        }
      });
    }
  });

  it("refuses input that makes no sense", () => {
    expect(() => fairShares(-1, claims(5))).toThrow(RangeError);
    expect(() => fairShares(1.5, claims(5))).toThrow(RangeError);
    expect(() => fairShares(10, claims(0))).toThrow(RangeError);
    expect(() => fairShares(10, claims(2.5))).toThrow(RangeError);
    expect(() =>
      fairShares(10, [
        { id: 1, requested: 1 },
        { id: 1, requested: 2 },
      ]),
    ).toThrow(RangeError);
  });

  it("returns an empty list for no claims", () => {
    expect(fairShares(10, [])).toEqual([]);
  });
});
