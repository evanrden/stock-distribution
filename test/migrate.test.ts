import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { findMismatches } from "../src/audit/reconcile.js";
import { migrate } from "../src/db/migrate.js";
import { createPool, type Pool, type PoolClient } from "../src/db/pool.js";

let pool: Pool;
beforeAll(() => {
  pool = createPool(inject("databaseUrl"));
});
afterAll(async () => {
  await pool.end();
});

describe("migrations", () => {
  it("running them again changes nothing", async () => {
    expect(await migrate(pool)).toEqual([]);
  });

  it("several servers starting at once don't apply a migration twice", async () => {
    const results = await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
    expect(results.flat()).toEqual([]);
  });
});

describe("database rules (the second guard, if the code ever has a bug)", () => {
  /** Runs SQL in a transaction that is always rolled back, so nothing is left behind. */
  async function inRollback(work: (db: PoolClient) => Promise<void>) {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await work(db);
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  }

  async function aBatch(db: PoolClient, received: number) {
    const p = await db.query<{ id: number }>("INSERT INTO products (sku, name) VALUES ('RULE-TEST', 'x') RETURNING id");
    const l = await db.query<{ id: number }>("INSERT INTO locations (code, name, kind) VALUES ('RULE-WH', 'x', 'WAREHOUSE') RETURNING id");
    const b = await db.query<{ id: number }>(
      "INSERT INTO batches (product_id, batch_code, expires_on, received_quantity) VALUES ($1, 'B', '2030-01-01', $2) RETURNING id",
      [p.rows[0]!.id, received],
    );
    return { locationId: l.rows[0]!.id, batchId: b.rows[0]!.id };
  }

  it("refuses negative stock", async () => {
    await inRollback(async (db) => {
      const { locationId, batchId } = await aBatch(db, 5);
      await expect(db.query("INSERT INTO stock (location_id, batch_id, quantity) VALUES ($1, $2, -1)", [locationId, batchId])).rejects.toMatchObject({
        code: "23514",
      });
    });
  });

  it("refuses a batch or a movement of 0 units", async () => {
    await inRollback(async (db) => {
      await expect(aBatch(db, 0)).rejects.toMatchObject({ code: "23514" });
    });
    await inRollback(async (db) => {
      const { locationId, batchId } = await aBatch(db, 5);
      await expect(
        db.query("INSERT INTO movements (kind, batch_id, to_location_id, quantity) VALUES ('RECEIPT', $1, $2, 0)", [batchId, locationId]),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });

  it("the audit sees a batch whose stock row is missing", async () => {
    await inRollback(async (db) => {
      const { batchId } = await aBatch(db, 7);
      expect(await findMismatches(db)).toContainEqual({ batchId, received: 7, onHand: 0, inTransit: 0, lost: 0 });
    });
  });
});
