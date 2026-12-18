import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audit } from "../src/audit/reconcile.js";
import { testApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  t = await testApp("2027-01-15"); // with 90 days' shelf life, a batch must expire after 2027-04-15
});
afterAll(async () => {
  await t.close();
});

type Line = { status: string; allocated: number | null; reserved: { batchCode: string; quantity: number }[] };
const lineOf = async (requestId: number, index = 0): Promise<Line> => (await t.get(`/requests/${requestId}`)).json().lines[index];

describe("POST /requests", () => {
  it("a store asks for products, and the request waits until stock is allocated", async () => {
    const { store, product } = await t.basics();
    const res = await t.post("/requests", { storeId: store.id, lines: [{ productId: product.id, quantity: 30 }] });
    expect(res.statusCode).toBe(201);
    const created = res.json();
    expect(created).toMatchObject({
      storeId: store.id,
      storeCode: store.code,
      lines: [{ productId: product.id, sku: product.sku, requested: 30, allocated: null, status: "WAITING", reserved: [] }],
    });
    expect((await t.get(`/requests/${created.id}`)).json()).toEqual(created);
  });

  it("refuses a warehouse asking for stock (422) and unknown stores or products (404)", async () => {
    const { warehouse, store, product } = await t.basics();
    expect((await t.post("/requests", { storeId: warehouse.id, lines: [{ productId: product.id, quantity: 1 }] })).statusCode).toBe(422);
    expect((await t.post("/requests", { storeId: 999999, lines: [{ productId: product.id, quantity: 1 }] })).statusCode).toBe(404);
    const unknownProduct = await t.post("/requests", { storeId: store.id, lines: [{ productId: 999999, quantity: 1 }] });
    expect(unknownProduct.statusCode).toBe(404);
    expect(unknownProduct.json().detail).toContain("999999");
  });

  it("rejects an empty request, the same product twice, and bad quantities (400)", async () => {
    const { store, product } = await t.basics();
    for (const lines of [
      [],
      [
        { productId: product.id, quantity: 1 },
        { productId: product.id, quantity: 2 },
      ],
      [{ productId: product.id, quantity: 0 }],
      [{ productId: product.id, quantity: "5" }],
      [{ productId: product.id, quantity: 1.5 }],
      [{ productId: product.id }],
    ]) {
      expect((await t.post("/requests", { storeId: store.id, lines })).statusCode, JSON.stringify(lines)).toBe(400);
    }
  });

  it("answers 404 for a request that doesn't exist", async () => {
    expect((await t.get("/requests/999999")).statusCode).toBe(404);
    expect((await t.get("/requests/abc")).statusCode).toBe(404);
  });
});

describe("POST /allocations", () => {
  it("fills every request when there is enough, soonest expiry first, and keeps the units in the warehouse", async () => {
    const { warehouse, store, product } = await t.basics();
    const store2 = await t.store("Store 2");
    await t.receive(warehouse.id, product.id, "LATE", "2027-12-31", 60);
    await t.receive(warehouse.id, product.id, "SOON", "2027-06-30", 40);
    const r1 = await t.request(store.id, [{ productId: product.id, quantity: 30 }]);
    const r2 = await t.request(store2.id, [{ productId: product.id, quantity: 20 }]);

    const res = await t.allocate(warehouse.id, product.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      available: 100,
      requested: 50,
      lines: [
        { requestId: r1.id, requested: 30, allocated: 30 },
        { requestId: r2.id, requested: 20, allocated: 20 },
      ],
    });

    // The earlier request gets the batch that expires first; the next one takes the rest of it.
    expect(await lineOf(r1.id)).toMatchObject({ status: "FULL", allocated: 30, reserved: [{ batchCode: "SOON", quantity: 30 }] });
    expect(await lineOf(r2.id)).toMatchObject({
      status: "FULL",
      reserved: [
        { batchCode: "SOON", quantity: 10 },
        { batchCode: "LATE", quantity: 10 },
      ],
    });

    // Reserved, not moved: all 100 are still in the warehouse, 50 of them promised.
    const stock = (await t.get(`/products/${product.id}/stock`)).json();
    expect(stock).toMatchObject({ total: 100, reserved: 50 });
    await t.expectStockToAddUp();
  });

  it("splits fairly when there isn't enough: 100 units for 60/50/40 is 40/33/27", async () => {
    const { warehouse, store, product } = await t.basics();
    const stores = [store, await t.store("B"), await t.store("C")];
    await t.receive(warehouse.id, product.id, "LOT", "2027-12-31", 100);
    const requests = [];
    for (const [i, quantity] of [60, 50, 40].entries()) {
      requests.push(await t.request(stores[i]!.id, [{ productId: product.id, quantity }]));
    }

    const res = (await t.allocate(warehouse.id, product.id)).json();
    expect(res.lines.map((l: { allocated: number }) => l.allocated)).toEqual([40, 33, 27]);
    for (const r of requests) {
      expect((await lineOf(r.id)).status).toBe("PARTIAL");
    }
    expect((await t.get(`/products/${product.id}/stock`)).json()).toMatchObject({ total: 100, reserved: 100 });

    // Everything is promised now, so a later request gets nothing.
    const late = await t.request(store.id, [{ productId: product.id, quantity: 5 }]);
    expect((await t.allocate(warehouse.id, product.id)).json()).toMatchObject({ available: 0, lines: [{ allocated: 0 }] });
    expect(await lineOf(late.id)).toMatchObject({ status: "NONE", allocated: 0, reserved: [] });
    await t.expectStockToAddUp();
  });

  it("does not count batches that expire too soon to ship", async () => {
    const { warehouse, store, product } = await t.basics();
    await t.receive(warehouse.id, product.id, "GOOD", "2027-12-31", 50);
    await t.receive(warehouse.id, product.id, "SHORT", "2027-03-01", 30); // only 45 days left
    const r = await t.request(store.id, [{ productId: product.id, quantity: 70 }]);

    expect((await t.allocate(warehouse.id, product.id)).json()).toMatchObject({ available: 50, lines: [{ allocated: 50 }] });
    expect(await lineOf(r.id)).toMatchObject({ status: "PARTIAL", reserved: [{ batchCode: "GOOD", quantity: 50 }] });
    await t.expectStockToAddUp();
  });

  it("a later run only allocates new requests, from what is still unreserved", async () => {
    const { warehouse, store, product } = await t.basics();
    await t.receive(warehouse.id, product.id, "LOT", "2027-12-31", 100);
    const first = await t.request(store.id, [{ productId: product.id, quantity: 70 }]);
    await t.allocate(warehouse.id, product.id);

    const second = await t.request(store.id, [{ productId: product.id, quantity: 50 }]);
    const res = (await t.allocate(warehouse.id, product.id)).json();
    expect(res).toMatchObject({ available: 30, requested: 50, lines: [{ requestId: second.id, allocated: 30 }] });
    expect(await lineOf(first.id)).toMatchObject({ allocated: 70, status: "FULL" });
    await t.expectStockToAddUp();
  });

  it("only allocates the product it was asked to; other lines keep waiting", async () => {
    const { warehouse, store, product } = await t.basics();
    const other = (await t.post("/products", { sku: `OTHER-${product.id}`, name: "Toner" })).json();
    await t.receive(warehouse.id, product.id, "A", "2027-12-31", 10);
    await t.receive(warehouse.id, other.id, "B", "2027-12-31", 10);
    const r = await t.request(store.id, [
      { productId: product.id, quantity: 5 },
      { productId: other.id, quantity: 5 },
    ]);

    await t.allocate(warehouse.id, product.id);
    expect((await lineOf(r.id, 0)).status).toBe("FULL");
    expect((await lineOf(r.id, 1)).status).toBe("WAITING");
  });

  it("with nothing waiting, changes nothing", async () => {
    const { warehouse, product } = await t.basics();
    await t.receive(warehouse.id, product.id, "LOT", "2027-12-31", 10);
    expect((await t.allocate(warehouse.id, product.id)).json()).toMatchObject({ available: 10, requested: 0, lines: [] });
    expect((await t.get(`/products/${product.id}/stock`)).json().reserved).toBe(0);
  });

  it("refuses a store as the source (422), unknown ids (404) and a bad body (400)", async () => {
    const { warehouse, store, product } = await t.basics();
    expect((await t.allocate(store.id, product.id)).statusCode).toBe(422);
    expect((await t.allocate(warehouse.id, 999999)).statusCode).toBe(404);
    expect((await t.allocate(999999, product.id)).statusCode).toBe(404);
    expect((await t.post("/allocations", { warehouseId: warehouse.id })).statusCode).toBe(400);
  });
});

describe("database guard", () => {
  it("refuses to mark more units reserved than are on the shelf, even if the code tried", async () => {
    const { warehouse, product } = await t.basics();
    const batch = await t.receive(warehouse.id, product.id, "LOT", "2027-12-31", 10);
    await expect(
      t.pool.query("UPDATE stock SET reserved = 11 WHERE location_id = $1 AND batch_id = $2", [warehouse.id, batch.batchId]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("the audit spots a reservation that doesn't match the reserved count", async () => {
    const { warehouse, store, product } = await t.basics();
    const batch = await t.receive(warehouse.id, product.id, "LOT", "2027-12-31", 10);
    await t.request(store.id, [{ productId: product.id, quantity: 4 }]);
    await t.allocate(warehouse.id, product.id);

    const db = await t.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("UPDATE stock SET reserved = 3 WHERE location_id = $1 AND batch_id = $2", [warehouse.id, batch.batchId]);
      const result = await audit(db);
      expect(result.ok).toBe(false);
      expect(result.reservationProblems).toContain(`location ${warehouse.id} batch ${batch.batchId}: 3 marked reserved, 4 in reservations`);
      await db.query("ROLLBACK");
    } finally {
      db.release();
    }
    await t.expectStockToAddUp();
  });
});
