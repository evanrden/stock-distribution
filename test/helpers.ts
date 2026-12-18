import { randomUUID } from "node:crypto";
import { inject } from "vitest";
import { buildApp } from "../src/app.js";
import { audit } from "../src/audit/reconcile.js";
import type { IsoDate } from "../src/dates.js";
import { createPool } from "../src/db/pool.js";

/** Every test file shares one database, so names must never collide: WH-1A2B3C4D. */
export function unique(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

/**
 * Builds the app against the test database with a fixed "today" the test can move.
 * `app.inject()` sends fake HTTP requests without opening a port (like Laravel's $this->postJson).
 */
export async function testApp(startDay: IsoDate = "2027-01-15", options: { lockTimeoutMs?: number } = {}) {
  const pool = createPool(inject("databaseUrl"), options);
  let today = startDay;
  const app = buildApp({ pool, today: () => today, minShelfLifeDays: 90 });
  await app.ready();

  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url, payload: body as object, headers });
  const get = (url: string) => app.inject({ method: "GET", url });

  return {
    app,
    pool,
    post,
    get,
    setToday(day: IsoDate) {
      today = day;
    },
    /** A warehouse, a store and a product with fresh unique codes. */
    async basics() {
      const warehouse = (await post("/locations", { code: unique("WH"), name: "Central warehouse", kind: "WAREHOUSE" })).json();
      const store = (await post("/locations", { code: unique("ST"), name: "Store", kind: "STORE" })).json();
      const product = (await post("/products", { sku: unique("SKU"), name: "Matte lipstick 01" })).json();
      return { warehouse, store, product };
    },
    /** Another store, for tests that need several. */
    async store(name = "Store") {
      return (await post("/locations", { code: unique("ST"), name, kind: "STORE" })).json();
    },
    async receive(warehouseId: number, productId: number, batchCode: string, expiresOn: IsoDate, quantity: number) {
      const res = await post("/receipts", { warehouseId, productId, batchCode, expiresOn, quantity });
      if (res.statusCode !== 201) throw new Error(`receive failed: ${res.body}`);
      return res.json();
    },
    async request(storeId: number, lines: { productId: number; quantity: number }[]) {
      const res = await post("/requests", { storeId, lines });
      if (res.statusCode !== 201) throw new Error(`request failed: ${res.body}`);
      return res.json();
    },
    async allocate(warehouseId: number, productId: number) {
      return post("/allocations", { warehouseId, productId });
    },
    /**
     * Opens `n` database connections before a test sends requests at the same moment. Without
     * this, the first request reuses an open connection and finishes in a few milliseconds while
     * the others are still connecting, so they never really overlap (a real, busy server already
     * has its connections open).
     */
    async warmUp(n = 8) {
      const clients = await Promise.all(Array.from({ length: n }, () => pool.connect()));
      for (const client of clients) client.release();
    },
    /**
     * Makes "at the same moment" certain instead of lucky. Holds a row lock (`lockSql`) on its own
     * connection, starts the requests, waits until `waiting` sessions are stuck behind a lock in
     * PostgreSQL, then lets go, so they all reach the shared rows together.
     *
     * Without this the first request can finish before the others have started, and a test can
     * pass even with the locking removed from the code (this happened while building it).
     */
    async allAtOnce<T>(lockSql: string, params: unknown[], waiting: number, fire: () => Promise<T>[]): Promise<T[]> {
      await this.warmUp(waiting + 1);
      const gate = await pool.connect();
      try {
        await gate.query("BEGIN");
        await gate.query(lockSql, params);
        const pending = Promise.all(fire());
        await this.waitForLockWaiters(waiting);
        await gate.query("ROLLBACK");
        return await pending;
      } finally {
        gate.release();
      }
    },
    /** Waits (up to 3 s) until at least `n` database sessions are stuck waiting for a lock. */
    async waitForLockWaiters(n: number) {
      // Polled on the pool, not inside the gate's transaction: there pg_stat_activity is a frozen snapshot.
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const { rows } = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        if ((rows[0]?.n ?? 0) >= n) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    async expectStockToAddUp() {
      const result = await audit(pool);
      if (!result.ok) {
        throw new Error(`stock does not add up: ${JSON.stringify(result)}`);
      }
    },
    async close() {
      await app.close();
      await pool.end();
    },
  };
}
