import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { testApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  t = await testApp("2027-01-15");
});
afterAll(async () => {
  await t.close();
});

/** Reads GET /metrics and returns the value of one series, e.g. value('stock_units_moved_total{movement="lost"}'). */
async function scrape() {
  const res = await t.get("/metrics");
  expect(res.statusCode).toBe(200);
  const text = res.body;
  return {
    text,
    value(series: string): number {
      const line = text.split("\n").find((l) => l.startsWith(`${series} `));
      if (!line) throw new Error(`no series ${series} in /metrics`);
      return Number(line.slice(series.length + 1));
    },
  };
}
const moved = (movement: string) => `stock_units_moved_total{movement="${movement}"}`;

describe("GET /metrics", () => {
  it("answers in Prometheus text format, with every series present from the start", async () => {
    const res = await t.get("/metrics");
    expect(res.headers["content-type"]).toContain("text/plain");
    const m = await scrape();
    for (const movement of ["received", "dispatched", "delivered", "lost"]) expect(m.value(moved(movement))).toBeGreaterThanOrEqual(0);
    for (const reason of ["lock_timeout", "deadlock", "pool_busy"]) {
      expect(m.value(`stock_retryable_errors_total{reason="${reason}"}`)).toBeGreaterThanOrEqual(0);
    }
    expect(m.text).toContain("stock_process_resident_memory_bytes");
  });

  it("counts units received, dispatched, delivered and lost, matching the stock view", async () => {
    const before = await scrape();
    const { warehouse, store, product } = await t.basics();
    const batch = await t.receive(warehouse.id, product.id, "M1", "2027-12-31", 50);
    await t.request(store.id, [{ productId: product.id, quantity: 20 }]);
    await t.allocate(warehouse.id, product.id);
    const shipment = (await t.post("/shipments", { warehouseId: warehouse.id, storeId: store.id })).json();
    await t.post(`/shipments/${shipment.id}/dispatch`, {});
    await t.post(`/shipments/${shipment.id}/receive`, { lines: [{ batchId: batch.batchId, received: 17 }] });

    const after = await scrape();
    // Other test files share the database but not this app's counters, so the change is exact.
    const delta = (movement: string) => after.value(moved(movement)) - before.value(moved(movement));
    expect([delta("received"), delta("dispatched"), delta("delivered"), delta("lost")]).toEqual([50, 20, 17, 3]);
    expect((await t.get(`/products/${product.id}/stock`)).json()).toMatchObject({ total: 47, lost: 3 });
  });

  it("does not count work that was refused or rolled back", async () => {
    const { warehouse, store, product } = await t.basics();
    const batch = await t.receive(warehouse.id, product.id, "M2", "2027-12-31", 10);
    await t.request(store.id, [{ productId: product.id, quantity: 10 }]);
    await t.allocate(warehouse.id, product.id);
    const shipment = (await t.post("/shipments", { warehouseId: warehouse.id, storeId: store.id })).json();
    await t.post(`/shipments/${shipment.id}/dispatch`, {});
    const before = await scrape();

    expect((await t.post(`/shipments/${shipment.id}/dispatch`, {})).statusCode).toBe(409); // twice
    expect((await t.post(`/shipments/${shipment.id}/receive`, { lines: [{ batchId: batch.batchId, received: 11 }] })).statusCode).toBe(422);
    expect((await t.post("/receipts", { warehouseId: warehouse.id, productId: product.id, batchCode: "M2", expiresOn: "2027-12-31", quantity: 10 })).statusCode).toBe(409);

    const after = await scrape();
    for (const movement of ["received", "dispatched", "delivered", "lost"]) {
      expect(after.value(moved(movement)), movement).toBe(before.value(moved(movement)));
    }
  });

  it("labels requests by route template, so ids don't create new series", async () => {
    const { product } = await t.basics();
    await t.get(`/products/${product.id}/stock`);
    await t.get("/products/999999/stock");
    await t.get("/no-such-page-1");
    await t.get("/no-such-page-2");
    const m = await scrape();
    expect(m.value('stock_http_requests_total{method="GET",route="/products/:id/stock",status="200"}')).toBeGreaterThanOrEqual(1);
    expect(m.value('stock_http_requests_total{method="GET",route="/products/:id/stock",status="404"}')).toBeGreaterThanOrEqual(1);
    expect(m.value('stock_http_requests_total{method="GET",route="unmatched",status="404"}')).toBeGreaterThanOrEqual(2);
    expect(m.text).not.toContain(`/products/${product.id}/stock`);
    expect(m.text).not.toContain("no-such-page");
    expect(m.text).not.toContain('route="/metrics"'); // scrapes don't count themselves
  });

  it("shows the current units, connections and whether the audit passes, read from the database", async () => {
    const m = await scrape();
    expect(m.value('stock_units{state="on_shelf"}')).toBeGreaterThan(0);
    expect(m.value('stock_units{state="reserved"}')).toBeGreaterThanOrEqual(0);
    expect(m.value('stock_units{state="in_transit"}')).toBeGreaterThanOrEqual(0);
    expect(m.value('stock_db_pool_connections{state="open"}')).toBeGreaterThanOrEqual(1);
    expect(m.value("stock_audit_ok")).toBe(1);
  });

  it("the audit gauge drops to 0 when a unit goes missing", async () => {
    // The gauge reads committed data on its own connection, so the data has to be broken for real.
    // That happens in a database of its own: the shared one must always add up for the other tests.
    const url = new URL(inject("databaseUrl"));
    const name = `audit_${randomUUID().slice(0, 8)}`;
    const admin = new pg.Client({ connectionString: url.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    url.pathname = `/${name}`;
    const pool = createPool(url.toString());
    const app = buildApp({ pool, today: () => "2027-01-15", minShelfLifeDays: 90 });
    try {
      await migrate(pool);
      const post = (path: string, payload: object) => app.inject({ method: "POST", url: path, payload });
      const warehouse = (await post("/locations", { code: "WH-AUDIT", name: "WH", kind: "WAREHOUSE" })).json();
      const product = (await post("/products", { sku: "SKU-AUDIT", name: "x" })).json();
      const batch = (await post("/receipts", { warehouseId: warehouse.id, productId: product.id, batchCode: "B", expiresOn: "2027-12-31", quantity: 10 })).json();
      const gauge = async () => {
        const line = (await app.inject({ method: "GET", url: "/metrics" })).body.split("\n").find((l) => l.startsWith("stock_audit_ok "));
        return Number(line?.split(" ")[1]);
      };
      expect(await gauge()).toBe(1);
      await pool.query("UPDATE stock SET quantity = 9 WHERE batch_id = $1", [batch.batchId]); // a unit vanishes, no record
      expect(await gauge()).toBe(0);
    } finally {
      await app.close();
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    }
  });

  it("still answers when the database is down: process numbers kept, stock_db_up 0, no stale stock numbers", async () => {
    const pool = createPool("postgres://postgres:postgres@127.0.0.1:1/none", { connectTimeoutMs: 1000 });
    const app = buildApp({ pool, today: () => "2027-01-15", minShelfLifeDays: 90 }, { logStream: { write: () => {} } });
    try {
      const started = Date.now();
      const res = await app.inject({ method: "GET", url: "/metrics" });
      expect(res.statusCode).toBe(200);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(res.body).toContain("stock_db_up 0");
      expect(res.body).toContain("stock_process_cpu_seconds_total");
      expect(res.body).not.toMatch(/^stock_units\{/m);
      expect(res.body).toMatch(/^stock_audit_ok nan$/im); // unknown, not "wrong" (prom-client prints "Nan")
    } finally {
      await app.close();
      await pool.end();
    }
  });

  it("answers at once when every app connection is busy, and shows the requests waiting", async () => {
    const pool = createPool(inject("databaseUrl"), { connectTimeoutMs: 3000 });
    const app = buildApp({ pool, today: () => "2027-01-15", minShelfLifeDays: 90 }, { logStream: { write: () => {} } });
    const held = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
    try {
      const stuck = app.inject({ method: "GET", url: "/locations" }); // waits for a connection
      await new Promise((r) => setTimeout(r, 100));
      const started = Date.now();
      const res = await app.inject({ method: "GET", url: "/metrics" });
      expect(res.statusCode).toBe(200);
      expect(Date.now() - started).toBeLessThan(1500);
      expect(res.body).toContain('stock_db_pool_connections{state="waiting"} 1');
      expect(res.body).toContain("stock_db_up 1");
      expect(res.body).toContain("stock_audit_ok 1");
      held.forEach((c) => c.release());
      expect((await stuck).statusCode).toBe(200);
    } finally {
      await app.close();
      await pool.end();
    }
  });

  it("counts 503 'retry' answers by reason", async () => {
    const quick = await testApp("2027-01-15", { lockTimeoutMs: 200 });
    try {
      const { warehouse, store, product } = await quick.basics();
      await quick.receive(warehouse.id, product.id, "LOT", "2027-12-31", 30);
      await quick.request(store.id, [{ productId: product.id, quantity: 10 }]);
      await quick.allocate(warehouse.id, product.id);
      const shipment = (await quick.post("/shipments", { warehouseId: warehouse.id, storeId: store.id })).json();
      const holder = await quick.pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM shipments WHERE id = $1 FOR UPDATE", [shipment.id]);
        expect((await quick.post(`/shipments/${shipment.id}/dispatch`, {})).statusCode).toBe(503);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      const text = (await quick.get("/metrics")).body;
      expect(text).toContain('stock_retryable_errors_total{reason="lock_timeout"} 1');
      expect(text).toContain('stock_units_moved_total{movement="dispatched"} 0'); // the 503 moved nothing
    } finally {
      await quick.close();
    }
  });
});
