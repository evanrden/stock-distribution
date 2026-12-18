import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { buildApp } from "../src/app.js";
import { createPool } from "../src/db/pool.js";
import { testApp, unique } from "./helpers.js";

// Problems found in the bug-check round. Each test failed before its fix.

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  t = await testApp("2027-01-15");
});
afterAll(async () => {
  await t.close();
});

describe("stock that became too short-dated while waiting to be dispatched", () => {
  async function pickedShipmentOfJuneStock() {
    const { warehouse, store, product } = await t.basics();
    const june = await t.receive(warehouse.id, product.id, "JUNE", "2027-06-30", 10);
    const request = await t.request(store.id, [{ productId: product.id, quantity: 10 }]);
    await t.allocate(warehouse.id, product.id); // 15 Jan: 166 days left, fine
    const shipment = (await t.post("/shipments", { warehouseId: warehouse.id, storeId: store.id })).json();
    return { warehouse, store, product, june, request, shipment };
  }

  it("is not dispatched: 422 with the batch and what to do", async () => {
    const { product, shipment } = await pickedShipmentOfJuneStock();
    t.setToday("2027-05-20"); // 41 days left, the minimum is 90
    try {
      const res = await t.post(`/shipments/${shipment.id}/dispatch`, {});
      expect(res.statusCode).toBe(422);
      expect(res.json().detail).toContain("JUNE");
      expect(res.json().detail).toContain("cancel");
      expect((await t.get(`/products/${product.id}/stock`)).json()).toMatchObject({ total: 10, reserved: 10, inTransit: 0 });
    } finally {
      t.setToday("2027-01-15");
    }
  });

  it("cancelling the picked shipment releases the units, and the request line keeps only what is still reserved", async () => {
    const { warehouse, store, product, request, shipment } = await pickedShipmentOfJuneStock();
    const res = await t.post(`/shipments/${shipment.id}/cancel`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "CANCELLED" });
    expect(res.json().cancelledAt).not.toBeNull();

    expect((await t.get(`/products/${product.id}/stock`)).json()).toMatchObject({ total: 10, reserved: 0 });
    expect((await t.get(`/requests/${request.id}`)).json().lines[0]).toMatchObject({ allocated: 0, status: "NONE", reserved: [] });
    await t.expectStockToAddUp();

    // The released units are free for the next request, and the cancelled shipment can't come back.
    await t.request(store.id, [{ productId: product.id, quantity: 4 }]);
    expect((await t.allocate(warehouse.id, product.id)).json()).toMatchObject({ available: 10, lines: [{ allocated: 4 }] });
    expect((await t.post(`/shipments/${shipment.id}/dispatch`, {})).statusCode).toBe(409);
    expect((await t.post(`/shipments/${shipment.id}/cancel`, {})).statusCode).toBe(409);
    await t.expectStockToAddUp();
  });

  it("a shipment already on the road can't be cancelled (409)", async () => {
    const { shipment } = await pickedShipmentOfJuneStock();
    await t.post(`/shipments/${shipment.id}/dispatch`, {});
    expect((await t.post(`/shipments/${shipment.id}/cancel`, {})).statusCode).toBe(409);
    expect((await t.post("/shipments/999999/cancel", {})).statusCode).toBe(404);
  });
});

describe("ids bigger than the database can hold", () => {
  it("are a 400 in a body and a 404 in a URL, never a 500", async () => {
    const { store, product } = await t.basics();
    const huge = 99_999_999_999;
    for (const [url, body] of [
      ["/allocations", { warehouseId: huge, productId: product.id }],
      ["/requests", { storeId: huge, lines: [{ productId: product.id, quantity: 1 }] }],
      ["/requests", { storeId: store.id, lines: [{ productId: huge, quantity: 1 }] }],
      ["/receipts", { warehouseId: 1, productId: huge, batchCode: "X", expiresOn: "2027-12-31", quantity: 1 }],
      ["/shipments", { warehouseId: huge, storeId: store.id }],
    ] as const) {
      expect((await t.post(url, body)).statusCode, `${url} ${JSON.stringify(body)}`).toBe(400);
    }
    expect((await t.get("/requests/2147483648")).statusCode).toBe(404);
    expect((await t.get("/requests/2147483647")).statusCode).toBe(404); // the largest id: valid, just not there
  });
});

describe("a database connection that drops while idle", () => {
  it("is logged, not allowed to crash the server", async () => {
    const pool = createPool(inject("databaseUrl"));
    try {
      expect(() => pool.emit("error", new Error("connection dropped"), undefined)).not.toThrow();
      expect((await pool.query<{ ok: number }>("SELECT 1 AS ok")).rows[0]?.ok).toBe(1); // still usable
    } finally {
      await pool.end();
    }
  });
});

describe("a retried store request (same Idempotency-Key)", () => {
  it("gets the first request back and the server does no further work: nothing is logged", async () => {
    const logged: string[] = [];
    const pool = createPool(inject("databaseUrl"));
    const app = buildApp({ pool, today: () => "2027-01-15", minShelfLifeDays: 90 }, { logStream: { write: (line) => logged.push(line) } });
    try {
      const post = (url: string, payload: object, headers: Record<string, string> = {}) => app.inject({ method: "POST", url, payload, headers });
      const store = (await post("/locations", { code: unique("ST"), name: "Store", kind: "STORE" })).json();
      const product = (await post("/products", { sku: unique("SKU"), name: "Serum" })).json();
      const body = { storeId: store.id, lines: [{ productId: product.id, quantity: 2 }] };
      const key = { "idempotency-key": unique("retry-key") };

      const first = await post("/requests", body, key);
      const again = await post("/requests", body, key);
      expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
      expect(again.json().id).toBe(first.json().id);

      await new Promise((resolve) => setTimeout(resolve, 200)); // let anything still running after the reply finish
      expect(logged).toEqual([]);
    } finally {
      await app.close();
      await pool.end();
    }
  });
});

describe("small things", () => {
  it("an unknown URL answers in the same error format as everything else", async () => {
    const res = await t.get("/nothing-here");
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.json()).toMatchObject({ status: 404, title: "Not Found" });
  });

  it("a name or batch code made only of spaces is a 400", async () => {
    const { warehouse, product } = await t.basics();
    expect((await t.post("/locations", { code: `BLANK-${product.id}`, name: "   ", kind: "STORE" })).statusCode).toBe(400);
    expect((await t.post("/products", { sku: `BLANK-${product.id}`, name: " " })).statusCode).toBe(400);
    const receipt = { warehouseId: warehouse.id, productId: product.id, batchCode: "  ", expiresOn: "2027-12-31", quantity: 1 };
    expect((await t.post("/receipts", receipt)).statusCode).toBe(400);
  });
});
