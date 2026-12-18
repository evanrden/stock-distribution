import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  t = await testApp("2027-01-15");
});
afterAll(async () => {
  await t.close();
});

const send = (body: unknown, key?: string) => t.post("/requests", body, key === undefined ? {} : { "idempotency-key": key });
const requestsOf = async (storeId: number) =>
  (await t.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM store_requests WHERE store_id = $1", [storeId])).rows[0]!.n;

describe("Idempotency-Key on POST /requests", () => {
  it("sending the same request again with the same key returns the first one, not a copy", async () => {
    const { store, product } = await t.basics();
    const body = { storeId: store.id, lines: [{ productId: product.id, quantity: 12 }] };
    const key = randomUUID();

    const first = await send(body, key);
    const again = await send(body, key);
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.json()).toEqual(first.json());
    expect(await requestsOf(store.id)).toBe(1);
  });

  it("8 copies at the same moment (a phone retrying fast) create exactly one request", async () => {
    const { store, product } = await t.basics();
    const body = { storeId: store.id, lines: [{ productId: product.id, quantity: 3 }] };
    const key = randomUUID();

    // Holding the store's row makes the first copy stop just after claiming the key, so the
    // other seven arrive while it is still unfinished.
    const results = await t.allAtOnce("SELECT 1 FROM locations WHERE id = $1 FOR UPDATE", [store.id], 8, () =>
      Array.from({ length: 8 }, () => send(body, key)),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
    expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
    expect(await requestsOf(store.id)).toBe(1);
  });

  it("reusing a key for a different request is refused (422), and nothing is created", async () => {
    const { store, product } = await t.basics();
    const key = randomUUID();
    await send({ storeId: store.id, lines: [{ productId: product.id, quantity: 5 }] }, key);
    const changed = await send({ storeId: store.id, lines: [{ productId: product.id, quantity: 6 }] }, key);
    expect(changed.statusCode).toBe(422);
    expect(changed.json().detail).toContain("Idempotency-Key");
    expect(await requestsOf(store.id)).toBe(1);
  });

  it("keys belong to one store: two stores may happen to use the same key", async () => {
    const { store, product } = await t.basics();
    const other = await t.store("Other");
    const key = randomUUID();
    expect((await send({ storeId: store.id, lines: [{ productId: product.id, quantity: 1 }] }, key)).statusCode).toBe(201);
    expect((await send({ storeId: other.id, lines: [{ productId: product.id, quantity: 1 }] }, key)).statusCode).toBe(201);
  });

  it("without a key, two sends are two requests (the client chose not to be protected)", async () => {
    const { store, product } = await t.basics();
    const body = { storeId: store.id, lines: [{ productId: product.id, quantity: 1 }] };
    await send(body);
    await send(body);
    expect(await requestsOf(store.id)).toBe(2);
  });

  it("rejects keys that are too short, too long or have odd characters (400)", async () => {
    const { store, product } = await t.basics();
    const body = { storeId: store.id, lines: [{ productId: product.id, quantity: 1 }] };
    for (const key of ["short", "x".repeat(101), "has spaces in it", "semi;colon-key", ""]) {
      expect((await send(body, key)).statusCode, JSON.stringify(key)).toBe(400);
    }
    expect(await requestsOf(store.id)).toBe(0);
  });

  it("a failed first attempt (unknown product) doesn't use up the key", async () => {
    const { store, product } = await t.basics();
    const key = randomUUID();
    expect((await send({ storeId: store.id, lines: [{ productId: 999999, quantity: 1 }] }, key)).statusCode).toBe(404);
    // The fixed request is a different body, and the key is still free because nothing was saved.
    expect((await send({ storeId: store.id, lines: [{ productId: product.id, quantity: 1 }] }, key)).statusCode).toBe(201);
  });
});

describe("the other writes are safe to retry without a key", () => {
  it("a supplier delivery sent twice: the batch code is unique, so the second is a 409 and stock is counted once", async () => {
    const { warehouse, product } = await t.basics();
    const body = { warehouseId: warehouse.id, productId: product.id, batchCode: "RETRY-1", expiresOn: "2027-12-31", quantity: 40 };
    await t.warmUp();
    const results = await Promise.all([t.post("/receipts", body), t.post("/receipts", body), t.post("/receipts", body)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
    expect((await t.get(`/products/${product.id}/stock`)).json().total).toBe(40);
    await t.expectStockToAddUp();
  });

  it("an allocation run repeated only picks up lines that are still waiting", async () => {
    const { warehouse, store, product } = await t.basics();
    await t.receive(warehouse.id, product.id, "LOT", "2027-12-31", 10);
    await t.request(store.id, [{ productId: product.id, quantity: 4 }]);
    expect((await t.allocate(warehouse.id, product.id)).json().lines).toHaveLength(1);
    expect((await t.allocate(warehouse.id, product.id)).json().lines).toHaveLength(0);
    expect((await t.get(`/products/${product.id}/stock`)).json().reserved).toBe(4);
  });
});
