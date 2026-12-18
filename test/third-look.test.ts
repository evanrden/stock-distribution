import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { createPool, type Pool } from "../src/db/pool.js";
import { testApp } from "./helpers.js";

// Problems found in the second bug-check round. Each test failed before its fix.

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  t = await testApp("2027-01-15");
});
afterAll(async () => {
  await t.close();
});

const after = <T>(ms: number, work: Promise<T>) =>
  Promise.race([work.then((value) => ({ settled: true as const, value })), new Promise<{ settled: false }>((r) => setTimeout(() => r({ settled: false }), ms))]);

describe("two servers starting at the same time", () => {
  it("the second waits for the first one's migrations instead of crashing on the lock timeout", async () => {
    const first = createPool(inject("databaseUrl"));
    const second = createPool(inject("databaseUrl"), { lockTimeoutMs: 300 });
    const holder = await first.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(727274)"); // the first server is mid-migration
      const migrating = migrate(second);
      expect((await after(1000, migrating)).settled).toBe(false); // still waiting, well past 300 ms
      await holder.query("SELECT pg_advisory_unlock(727274)");
      expect(await migrating).toEqual([]); // then finds nothing left to do
    } finally {
      holder.release();
      await first.end();
      await second.end();
    }
  });

  it("the migrations themselves still give up on a lock after the timeout", async () => {
    // Waiting forever for the migration lock is fine; an ALTER TABLE waiting forever behind live
    // traffic would queue every request behind it. So the limit comes back once the lock is held.
    const pool = createPool(inject("databaseUrl"), { lockTimeoutMs: 1234 });
    try {
      await migrate(pool);
      const c = await pool.connect();
      try {
        expect((await c.query<{ lock_timeout: string }>("SHOW lock_timeout")).rows[0]?.lock_timeout).toBe("1234ms");
      } finally {
        c.release();
      }
    } finally {
      await pool.end();
    }
  });
});

describe("every database connection busy", () => {
  it("answers 503 'retry' after a short wait instead of hanging", async () => {
    const pool = createPool(inject("databaseUrl"), { connectTimeoutMs: 300 });
    const app = buildApp({ pool, today: () => "2027-01-15", minShelfLifeDays: 90 }, { logStream: { write: () => {} } });
    const held = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
    try {
      const health = await after(3000, app.inject({ method: "GET", url: "/health" }));
      expect(health.settled && health.value.statusCode).toBe(503);

      const write = await after(3000, app.inject({ method: "POST", url: "/products", payload: { sku: "BUSY-1", name: "x" } }));
      expect(write.settled && write.value.statusCode).toBe(503);
      expect(write.settled && write.value.json()).toMatchObject({ retryable: true });
    } finally {
      held.forEach((c) => c.release());
      await app.close();
      await pool.end();
    }
  });
});

/**
 * Builds an app whose database pool runs `between` once, just before the first query that
 * contains `marker`, so a test can commit another change in the middle of a multi-query read.
 */
function appWithAPause(marker: string, between: () => Promise<unknown>) {
  const pool = createPool(inject("databaseUrl"));
  let armed = true;
  const pause = async (sql: unknown) => {
    if (armed && typeof sql === "string" && sql.includes(marker)) {
      armed = false;
      await between();
    }
  };
  const wrapQuery = <Q extends (...args: unknown[]) => unknown>(query: Q) =>
    (async (...args: unknown[]) => {
      // pg calls query() internally with a callback; those calls pass straight through.
      if (typeof args[args.length - 1] !== "function") await pause(args[0]);
      return query(...args);
    }) as unknown as Q;
  const p = pool as unknown as { query: (...a: unknown[]) => unknown; connect: (...a: unknown[]) => unknown };
  p.query = wrapQuery(p.query.bind(pool));
  const connect = p.connect.bind(pool);
  p.connect = (...args: unknown[]) => {
    if (args.length > 0) return connect(...args);
    return (connect() as Promise<{ query: (...a: unknown[]) => unknown }>).then((client) => {
      client.query = wrapQuery(client.query.bind(client));
      return client;
    });
  };
  return { pool: pool as Pool, app: buildApp({ pool, today: () => "2027-01-15", minShelfLifeDays: 90 }) };
}

describe("views that read several tables", () => {
  it("the stock view never counts a unit twice while a shipment is being dispatched", async () => {
    const { warehouse, store, product } = await t.basics();
    await t.receive(warehouse.id, product.id, "B1", "2027-12-31", 10);
    await t.request(store.id, [{ productId: product.id, quantity: 10 }]);
    await t.allocate(warehouse.id, product.id);
    const shipment = (await t.post("/shipments", { warehouseId: warehouse.id, storeId: store.id })).json();

    // The dispatch commits after the view has read the shelves but before it reads the road.
    const { pool, app } = appWithAPause("FROM shipment_lines sl", () => t.post(`/shipments/${shipment.id}/dispatch`, {}));
    try {
      const view = (await app.inject({ method: "GET", url: `/products/${product.id}/stock` })).json();
      expect(view.total + view.inTransit).toBe(10);
      expect((await t.get(`/shipments/${shipment.id}`)).json().status).toBe("IN_TRANSIT"); // the dispatch did happen
    } finally {
      await app.close();
      await pool.end();
    }
  });

  it("a request view shows its allocation and its reservations from the same moment", async () => {
    const { warehouse, store, product } = await t.basics();
    await t.receive(warehouse.id, product.id, "B1", "2027-12-31", 10);
    const request = await t.request(store.id, [{ productId: product.id, quantity: 4 }]);

    // The allocation commits after the view has read the lines but before it reads the reservations.
    const { pool, app } = appWithAPause("FROM reservations r", () => t.allocate(warehouse.id, product.id));
    try {
      const line = (await app.inject({ method: "GET", url: `/requests/${request.id}` })).json().lines[0];
      const reserved = line.reserved.reduce((sum: number, r: { quantity: number }) => sum + r.quantity, 0);
      expect(reserved).toBe(line.allocated ?? 0);
    } finally {
      await app.close();
      await pool.end();
    }
  });
});

describe("error titles", () => {
  it("a body over 1 MB is 413 'Content Too Large'", async () => {
    const res = await t.post("/products", { sku: "BIG-1", name: "x".repeat(1_100_000) });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ status: 413, title: "Content Too Large" });
  });
});
