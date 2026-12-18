import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findMismatches } from "../src/audit/reconcile.js";
import { testApp, unique } from "./helpers.js";

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  t = await testApp("2027-01-15");
});
afterAll(async () => {
  await t.close();
});

describe("locations and products", () => {
  it("creates and lists a warehouse and a store", async () => {
    const code = unique("WH");
    const created = await t.post("/locations", { code, name: "Cikarang DC", kind: "WAREHOUSE" });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ code, name: "Cikarang DC", kind: "WAREHOUSE" });

    const list = (await t.get("/locations")).json() as { code: string }[];
    expect(list.map((l) => l.code)).toContain(code);
  });

  it("refuses a second location or product with the same code (409)", async () => {
    const code = unique("ST");
    expect((await t.post("/locations", { code, name: "Store A", kind: "STORE" })).statusCode).toBe(201);
    expect((await t.post("/locations", { code, name: "Store B", kind: "STORE" })).statusCode).toBe(409);

    const sku = unique("SKU");
    expect((await t.post("/products", { sku, name: "Serum" })).statusCode).toBe(201);
    expect((await t.post("/products", { sku, name: "Serum again" })).statusCode).toBe(409);
  });

  it("rejects bad input with 400 and a reason", async () => {
    for (const body of [
      { code: "wh-lowercase", name: "x", kind: "WAREHOUSE" },
      { code: unique("WH"), name: "", kind: "WAREHOUSE" },
      { code: unique("WH"), name: "x", kind: "SHOP" },
      { code: unique("WH"), name: "x", kind: "STORE", extra: "field" },
      { name: "missing code", kind: "STORE" },
    ]) {
      const res = await t.post("/locations", body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.headers["content-type"]).toContain("application/problem+json");
      expect(res.json().detail).toBeTruthy();
    }
  });
});

describe("POST /receipts", () => {
  it("adds a delivery to the warehouse as a new batch, and the stock adds up", async () => {
    const { warehouse, product } = await t.basics();
    const res = await t.post("/receipts", {
      warehouseId: warehouse.id,
      productId: product.id,
      batchCode: "LOT-2401",
      expiresOn: "2027-12-31",
      quantity: 120,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ batchCode: "LOT-2401", expiresOn: "2027-12-31", quantity: 120 });

    const stock = (await t.get(`/products/${product.id}/stock`)).json();
    expect(stock.total).toBe(120);
    expect(stock.locations).toEqual([
      {
        locationId: warehouse.id,
        code: warehouse.code,
        kind: "WAREHOUSE",
        quantity: 120,
        reserved: 0,
        batches: [{ batchId: res.json().batchId, batchCode: "LOT-2401", expiresOn: "2027-12-31", quantity: 120, reserved: 0 }],
      },
    ]);
    await t.expectStockToAddUp();
  });

  it("lists a product's batches soonest expiry first", async () => {
    const { warehouse, product } = await t.basics();
    for (const [batchCode, expiresOn] of [
      ["LATE", "2028-03-01"],
      ["EARLY", "2027-05-01"],
      ["MIDDLE", "2027-09-01"],
    ]) {
      await t.post("/receipts", { warehouseId: warehouse.id, productId: product.id, batchCode, expiresOn, quantity: 10 });
    }
    const stock = (await t.get(`/products/${product.id}/stock`)).json();
    expect(stock.total).toBe(30);
    expect(stock.locations[0].batches.map((b: { batchCode: string }) => b.batchCode)).toEqual(["EARLY", "MIDDLE", "LATE"]);
  });

  it("returns dates exactly as sent, never shifted by a time zone", async () => {
    const { warehouse, product } = await t.basics();
    // 1 January is where a UTC+7 shift would show as "2027-12-31".
    await t.post("/receipts", { warehouseId: warehouse.id, productId: product.id, batchCode: "NY", expiresOn: "2028-01-01", quantity: 1 });
    const stock = (await t.get(`/products/${product.id}/stock`)).json();
    expect(stock.locations[0].batches[0].expiresOn).toBe("2028-01-01");
  });

  it("refuses a batch that has already expired, or expires today (422)", async () => {
    const { warehouse, product } = await t.basics();
    for (const expiresOn of ["2027-01-14", "2027-01-15"]) {
      const res = await t.post("/receipts", { warehouseId: warehouse.id, productId: product.id, batchCode: unique("B"), expiresOn, quantity: 5 });
      expect(res.statusCode, expiresOn).toBe(422);
    }
    const ok = await t.post("/receipts", { warehouseId: warehouse.id, productId: product.id, batchCode: unique("B"), expiresOn: "2027-01-16", quantity: 5 });
    expect(ok.statusCode).toBe(201);
  });

  it("only accepts deliveries into a warehouse, not a store (422)", async () => {
    const { store, product } = await t.basics();
    const res = await t.post("/receipts", { warehouseId: store.id, productId: product.id, batchCode: "X1", expiresOn: "2027-12-31", quantity: 5 });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toContain("warehouse");
  });

  it("answers 404 for a warehouse or product that doesn't exist", async () => {
    const { warehouse, product } = await t.basics();
    const noWarehouse = await t.post("/receipts", { warehouseId: 999999, productId: product.id, batchCode: "X", expiresOn: "2027-12-31", quantity: 5 });
    const noProduct = await t.post("/receipts", { warehouseId: warehouse.id, productId: 999999, batchCode: "X", expiresOn: "2027-12-31", quantity: 5 });
    expect(noWarehouse.statusCode).toBe(404);
    expect(noProduct.statusCode).toBe(404);
  });

  it("refuses the same batch code twice for one product, and adds no stock (409)", async () => {
    const { warehouse, product } = await t.basics();
    const body = { warehouseId: warehouse.id, productId: product.id, batchCode: "DUP-1", expiresOn: "2027-12-31", quantity: 50 };
    expect((await t.post("/receipts", body)).statusCode).toBe(201);
    expect((await t.post("/receipts", body)).statusCode).toBe(409);
    expect((await t.get(`/products/${product.id}/stock`)).json().total).toBe(50);
    await t.expectStockToAddUp();
  });

  it("does not guess types: a quantity sent as text or with decimals is a 400", async () => {
    const { warehouse, product } = await t.basics();
    const base = { warehouseId: warehouse.id, productId: product.id, batchCode: unique("B"), expiresOn: "2027-12-31" };
    for (const quantity of ["50", 2.5, 0, -5, 1_000_001, null]) {
      const res = await t.post("/receipts", { ...base, quantity });
      expect(res.statusCode, String(quantity)).toBe(400);
    }
    expect((await t.post("/receipts", { ...base, warehouseId: String(warehouse.id), quantity: 5 })).statusCode).toBe(400);
    expect((await t.get(`/products/${product.id}/stock`)).json().total).toBe(0);
  });

  it("rejects dates that don't exist (400)", async () => {
    const { warehouse, product } = await t.basics();
    for (const expiresOn of ["2027-02-30", "2027-13-01", "31-12-2027", "tomorrow"]) {
      const res = await t.post("/receipts", { warehouseId: warehouse.id, productId: product.id, batchCode: unique("B"), expiresOn, quantity: 5 });
      expect(res.statusCode, expiresOn).toBe(400);
    }
  });

  it("rejects a body that isn't JSON with 400, not 500", async () => {
    const res = await t.app.inject({
      method: "POST",
      url: "/receipts",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("GET /products/:id/stock", () => {
  it("answers 404 for an unknown product or an id that isn't a number", async () => {
    for (const id of ["999999", "abc", "1.5", "-1", "0", "99999999999999999999"]) {
      expect((await t.get(`/products/${id}/stock`)).statusCode, id).toBe(404);
    }
  });

  it("shows a product with no stock as total 0", async () => {
    const { product } = await t.basics();
    expect((await t.get(`/products/${product.id}/stock`)).json()).toMatchObject({ total: 0, locations: [] });
  });
});

describe("GET /audit/stock", () => {
  it("reports ok when every batch adds up", async () => {
    expect((await t.get("/audit/stock")).json()).toEqual({ ok: true, mismatches: [], reservationProblems: [] });
  });

  it("catches a unit that went missing without a record", async () => {
    const { warehouse, product } = await t.basics();
    const batch = (await t.post("/receipts", { warehouseId: warehouse.id, productId: product.id, batchCode: "LEAK", expiresOn: "2027-12-31", quantity: 10 })).json();
    const db = await t.pool.connect();
    try {
      await db.query("BEGIN");
      // Simulate a bug: stock changed directly, with no movement written. Rolled back afterwards.
      await db.query("UPDATE stock SET quantity = 9 WHERE batch_id = $1", [batch.batchId]);
      expect(await findMismatches(db)).toEqual([{ batchId: batch.batchId, received: 10, onHand: 9, inMovements: 10 }]);
      await db.query("ROLLBACK");
    } finally {
      db.release();
    }
    await t.expectStockToAddUp();
  });
});
