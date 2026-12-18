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
