import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testApp } from "./helpers.js";

// These tests send several requests at the same moment. app.inject() runs them in this process,
// but each one takes its own database connection and transaction, so they really overlap in
// PostgreSQL, the same as requests from different phones would.

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  t = await testApp("2027-01-15");
});
afterAll(async () => {
  await t.close();
});

const statuses = (responses: { statusCode: number }[]) => responses.map((r) => r.statusCode).sort();

describe("allocation runs at the same moment", () => {
  it("8 runs at once promise every unit once: 100 units, 60/50/40 asked, 40/33/27 given", async () => {
    const { warehouse, store, product } = await t.basics();
    const stores = [store, await t.store("B"), await t.store("C")];
    await t.receive(warehouse.id, product.id, "LOT", "2027-12-31", 100);
    const requests = [];
    for (const [i, quantity] of [60, 50, 40].entries()) {
      requests.push(await t.request(stores[i]!.id, [{ productId: product.id, quantity }]));
    }

    const runs = await Promise.all(Array.from({ length: 8 }, () => t.allocate(warehouse.id, product.id)));
    expect(statuses(runs)).toEqual(Array(8).fill(200));

    // Exactly one run allocated the three lines; the other seven found nothing waiting.
    const allocatedLines = runs.flatMap((r) => r.json().lines);
    expect(allocatedLines.map((l: { allocated: number }) => l.allocated)).toEqual([40, 33, 27]);
    expect((await t.get(`/products/${product.id}/stock`)).json()).toMatchObject({ total: 100, reserved: 100 });
    await t.expectStockToAddUp();
  });

  it("stores keep sending requests while runs happen: never more promised than there is", async () => {
    const { warehouse, store, product } = await t.basics();
    await t.receive(warehouse.id, product.id, "LOT", "2027-12-31", 100);
    const stores = [store, await t.store("B"), await t.store("C"), await t.store("D")];

    const work: Promise<{ statusCode: number }>[] = [];
    for (let i = 0; i < 20; i++) {
      work.push(t.post("/requests", { storeId: stores[i % 4]!.id, lines: [{ productId: product.id, quantity: 7 + i }] }));
      if (i % 4 === 0) work.push(t.allocate(warehouse.id, product.id));
    }
    const results = await Promise.all(work);
    expect(results.every((r) => r.statusCode === 200 || r.statusCode === 201)).toBe(true);
    await t.allocate(warehouse.id, product.id); // allocate whatever is still waiting

    const stock = (await t.get(`/products/${product.id}/stock`)).json();
    expect(stock.total).toBe(100);
    expect(stock.reserved).toBe(100); // 350 units asked for in total, so everything is promised, and no more
    await t.expectStockToAddUp();
  });

  it("an allocation and a dispatch touching the same batch at once keep the numbers right", async () => {
    const { warehouse, store, product } = await t.basics();
    const other = await t.store("Other");
    await t.receive(warehouse.id, product.id, "LOT", "2027-12-31", 50);
    await t.request(store.id, [{ productId: product.id, quantity: 20 }]);
    await t.allocate(warehouse.id, product.id);
    const shipment = (await t.post("/shipments", { warehouseId: warehouse.id, storeId: store.id })).json();
    await t.request(other.id, [{ productId: product.id, quantity: 40 }]);

    const [dispatched, allocated] = await Promise.all([t.post(`/shipments/${shipment.id}/dispatch`, {}), t.allocate(warehouse.id, product.id)]);
    expect(dispatched.statusCode).toBe(200);
    expect(allocated.json().lines).toMatchObject([{ allocated: 30 }]);
    expect((await t.get(`/products/${product.id}/stock`)).json()).toMatchObject({ total: 30, reserved: 30, inTransit: 20 });
    await t.expectStockToAddUp();
  });
});

describe("shipment steps pressed several times at once", () => {
  async function shipmentOnItsWay() {
    const { warehouse, store, product } = await t.basics();
    const batch = await t.receive(warehouse.id, product.id, "LOT", "2027-12-31", 30);
    await t.request(store.id, [{ productId: product.id, quantity: 10 }]);
    await t.allocate(warehouse.id, product.id);
    const shipment = (await t.post("/shipments", { warehouseId: warehouse.id, storeId: store.id })).json();
    return { warehouse, store, product, batch, shipment };
  }

  it("5 dispatches at once: one goes through, four get 409, stock leaves the shelf once", async () => {
    const { product, shipment } = await shipmentOnItsWay();
    const results = await Promise.all(Array.from({ length: 5 }, () => t.post(`/shipments/${shipment.id}/dispatch`, {})));
    expect(statuses(results)).toEqual([200, 409, 409, 409, 409]);
    expect((await t.get(`/products/${product.id}/stock`)).json()).toMatchObject({ total: 20, inTransit: 10 });
    await t.expectStockToAddUp();
  });

  it("5 receipts at once: one goes through, four get 409, the store gets the units once", async () => {
    const { store, product, batch, shipment } = await shipmentOnItsWay();
    await t.post(`/shipments/${shipment.id}/dispatch`, {});
    const count = { lines: [{ batchId: batch.batchId, received: 10 }] };
    const results = await Promise.all(Array.from({ length: 5 }, () => t.post(`/shipments/${shipment.id}/receive`, count)));
    expect(statuses(results)).toEqual([200, 409, 409, 409, 409]);
    const atStore = (await t.get(`/products/${product.id}/stock`)).json().locations.find((l: { locationId: number }) => l.locationId === store.id);
    expect(atStore.quantity).toBe(10);
    await t.expectStockToAddUp();
  });

  it("two shipments created at once for one store: one gets the stock, the other 422", async () => {
    const { warehouse, store, product } = await t.basics();
    await t.receive(warehouse.id, product.id, "LOT", "2027-12-31", 30);
    await t.request(store.id, [{ productId: product.id, quantity: 10 }]);
    await t.allocate(warehouse.id, product.id);
    const body = { warehouseId: warehouse.id, storeId: store.id };
    const results = await Promise.all([t.post("/shipments", body), t.post("/shipments", body)]);
    expect(statuses(results)).toEqual([201, 422]);
    await t.expectStockToAddUp();
  });
});

describe("a row that stays locked", () => {
  it("gives up after the lock timeout with 503 and 'retryable', saves nothing, and works on retry", async () => {
    const quick = await testApp("2027-01-15", { lockTimeoutMs: 300 });
    try {
      const { warehouse, store, product } = await quick.basics();
      await quick.receive(warehouse.id, product.id, "LOT", "2027-12-31", 30);
      await quick.request(store.id, [{ productId: product.id, quantity: 10 }]);
      await quick.allocate(warehouse.id, product.id);
      const shipment = (await quick.post("/shipments", { warehouseId: warehouse.id, storeId: store.id })).json();

      // Someone else holds the shipment row (e.g. a slow transaction).
      const holder = await quick.pool.connect();
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM shipments WHERE id = $1 FOR UPDATE", [shipment.id]);
      const started = Date.now();
      const blocked = await quick.post(`/shipments/${shipment.id}/dispatch`, {});
      const waited = Date.now() - started;
      await holder.query("ROLLBACK");
      holder.release();

      expect(blocked.statusCode).toBe(503);
      expect(blocked.headers["retry-after"]).toBe("1");
      expect(blocked.json()).toMatchObject({ retryable: true });
      expect(waited).toBeGreaterThanOrEqual(250);
      expect(waited).toBeLessThan(5000);
      expect((await quick.get(`/shipments/${shipment.id}`)).json().status).toBe("PICKED");

      expect((await quick.post(`/shipments/${shipment.id}/dispatch`, {})).statusCode).toBe(200);
      await quick.expectStockToAddUp();
    } finally {
      await quick.close();
    }
  });
});
