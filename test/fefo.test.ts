import { describe, expect, it } from "vitest";
import { addDays, isIsoDate, todayInJakarta } from "../src/dates.js";
import { type Batch, pickFefo } from "../src/picking/fefo.js";

const TODAY = "2027-01-15";
const SHELF_LIFE = 90; // a batch must still be good on 15 April 2027

const batches: Batch[] = [
  { batchId: 1, expiresOn: "2027-12-31", available: 40 },
  { batchId: 2, expiresOn: "2027-06-30", available: 30 },
  { batchId: 3, expiresOn: "2027-03-01", available: 50 }, // expires too soon: never shipped
  { batchId: 4, expiresOn: "2027-09-30", available: 20 },
];

describe("pickFefo", () => {
  it("takes the batch that expires soonest first", () => {
    expect(pickFefo(batches, 10, TODAY, SHELF_LIFE)).toEqual({
      picks: [{ batchId: 2, expiresOn: "2027-06-30", quantity: 10 }],
      shortfall: 0,
    });
  });

  it("moves on to the next batch when one runs out", () => {
    expect(pickFefo(batches, 45, TODAY, SHELF_LIFE).picks).toEqual([
      { batchId: 2, expiresOn: "2027-06-30", quantity: 30 },
      { batchId: 4, expiresOn: "2027-09-30", quantity: 15 },
    ]);
  });

  it("never ships a batch without enough shelf life left", () => {
    const all = pickFefo(batches, 90, TODAY, SHELF_LIFE);
    expect(all.picks.map((p) => p.batchId)).not.toContain(3);
    expect(all).toEqual({
      picks: [
        { batchId: 2, expiresOn: "2027-06-30", quantity: 30 },
        { batchId: 4, expiresOn: "2027-09-30", quantity: 20 },
        { batchId: 1, expiresOn: "2027-12-31", quantity: 40 },
      ],
      shortfall: 0,
    });
  });

  it("reports what it could not fill instead of failing", () => {
    // 90 usable units (batch 3 doesn't count), 100 asked for.
    expect(pickFefo(batches, 100, TODAY, SHELF_LIFE).shortfall).toBe(10);
  });

  it("treats a batch expiring exactly on the cut-off day as too short-dated", () => {
    const edge: Batch[] = [
      { batchId: 7, expiresOn: addDays(TODAY, SHELF_LIFE), available: 5 },
      { batchId: 8, expiresOn: addDays(TODAY, SHELF_LIFE + 1), available: 5 },
    ];
    expect(pickFefo(edge, 5, TODAY, SHELF_LIFE).picks.map((p) => p.batchId)).toEqual([8]);
  });

  it("breaks ties between same-day batches by batch id, so the result never changes", () => {
    const same: Batch[] = [
      { batchId: 9, expiresOn: "2027-08-01", available: 5 },
      { batchId: 5, expiresOn: "2027-08-01", available: 5 },
    ];
    expect(pickFefo(same, 7, TODAY, SHELF_LIFE).picks).toEqual([
      { batchId: 5, expiresOn: "2027-08-01", quantity: 5 },
      { batchId: 9, expiresOn: "2027-08-01", quantity: 2 },
    ]);
  });

  it("skips empty batches and does not change the input", () => {
    const input: Batch[] = [
      { batchId: 1, expiresOn: "2027-05-01", available: 0 },
      { batchId: 2, expiresOn: "2027-07-01", available: 3 },
    ];
    const copy = structuredClone(input);
    expect(pickFefo(input, 2, TODAY, SHELF_LIFE).picks.map((p) => p.batchId)).toEqual([2]);
    expect(input).toEqual(copy);
  });

  it("picked units always add up to what was asked for, minus the shortfall", () => {
    for (let quantity = 1; quantity <= 150; quantity++) {
      const result = pickFefo(batches, quantity, TODAY, SHELF_LIFE);
      const picked = result.picks.reduce((sum, p) => sum + p.quantity, 0);
      expect(picked + result.shortfall).toBe(quantity);
      expect(picked).toBe(Math.min(quantity, 90));
    }
  });

  it("refuses quantities that make no sense", () => {
    expect(() => pickFefo(batches, 0, TODAY, SHELF_LIFE)).toThrow(RangeError);
    expect(() => pickFefo(batches, -3, TODAY, SHELF_LIFE)).toThrow(RangeError);
    expect(() => pickFefo(batches, 2.5, TODAY, SHELF_LIFE)).toThrow(RangeError);
    expect(() => pickFefo(batches, 5, TODAY, -1)).toThrow(RangeError);
  });
});

describe("addDays", () => {
  it("crosses month and year ends, and knows leap years", () => {
    expect(addDays("2027-01-31", 1)).toBe("2027-02-01");
    expect(addDays("2027-12-31", 1)).toBe("2028-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2027-02-28", 1)).toBe("2027-03-01");
  });

  it("rejects dates that don't exist", () => {
    expect(() => addDays("2027-02-30", 1)).toThrow(RangeError);
    expect(() => addDays("not a date", 1)).toThrow(RangeError);
    expect(isIsoDate("2028-02-29")).toBe(true);
    expect(isIsoDate("2027-02-29")).toBe(false);
    expect(isIsoDate("2027-1-5")).toBe(false);
  });
});

describe("todayInJakarta", () => {
  it("uses Jakarta's date, not the server's (UTC) date", () => {
    // 20:00 UTC on 14 January is already 03:00 on 15 January in Jakarta (UTC+7).
    expect(todayInJakarta(new Date("2027-01-14T20:00:00Z"))).toBe("2027-01-15");
    expect(todayInJakarta(new Date("2027-01-14T16:59:00Z"))).toBe("2027-01-14");
  });
});
