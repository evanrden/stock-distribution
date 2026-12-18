import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audit } from "../src/audit/reconcile.js";
import { testApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  t = await testApp("2027-01-15");
});
afterAll(async () => {
  await t.close();
});

/** Warehouse with SOON (40, Jun 2027) and LATE (60, Dec 2027); a store request of `quantity`, allocated. */
async function reservedForAStore(quantity: number) {
  const { warehouse, store, product } = await t.basics();
  const soon = await t.receive(warehouse.id, product.id, "SOON", "2027-06-30", 40);
  const late = await t.receive(warehouse.id, product.id, "LATE", "2027-12-31", 60);
  await t.request(store.id, [{ productId: product.id, quantity }]);
  await t.allocate(warehouse.id, product.id);
  return { warehouse, store, product, soon, late };
}

const ship = (warehouseId: number, storeId: number) => t.post("/shipments", { warehouseId, storeId });
const dispatch = (id: number) => t.post(`/shipments/${id}/dispatch`, {});
const receive = (id: number, lines: unknown[]) => t.post(`/shipments/${id}/receive`, { lines });
const stockOf = async (productId: number) => (await t.get(`/products/${productId}/stock`)).json();

describe("a shipment from picking to the store shelf", () => {
  it("every unit is accounted for at each step: picked, in transit, received", async () => {
    const { warehouse, store, product, soon } = await reservedForAStore(30);

    const created = await ship(warehouse.id, store.id);
    expect(created.statusCode).toBe(201);
    const shipment = created.json();
    expect(shipment).toMatchObject({
      status: "PICKED",
      from: { locationId: warehouse.id },
      to: { locationId: store.id },
      dispatchedAt: null,
      lines: [{ batchId: soon.batchId, batchCode: "SOON", quantity: 30, received: null, missing: null }],
    });
    // Picked, not moved: still 100 in the warehouse, 30 of them promised.
    expect(await stockOf(product.id)).toMatchObject({ total: 100, reserved: 30, inTransit: 0, lost: 0 });
    await t.expectStockToAddUp();

    const onTheRoad = await dispatch(shipment.id);
    expect(onTheRoad.statusCode).toBe(200);
    expect(onTheRoad.json()).toMatchObject({ status: "IN_TRANSIT" });
    expect(onTheRoad.json().dispatchedAt).not.toBeNull();
    expect(await stockOf(product.id)).toMatchObject({ total: 70, reserved: 0, inTransit: 30, lost: 0 });
    await t.expectStockToAddUp();

    const arrived = await receive(shipment.id, [{ batchId: soon.batchId, received: 30 }]);
    expect(arrived.statusCode).toBe(200);
    expect(arrived.json()).toMatchObject({ status: "RECEIVED", lines: [{ quantity: 30, received: 30, missing: 0 }] });
    const stock = await stockOf(product.id);
    expect(stock).toMatchObject({ total: 100, reserved: 0, inTransit: 0, lost: 0 });
    expect(stock.locations).toContainEqual({
      locationId: store.id,
      code: store.code,
      kind: "STORE",
      quantity: 30,
      reserved: 0,
      batches: [{ batchId: soon.batchId, batchCode: "SOON", expiresOn: "2027-06-30", quantity: 30, reserved: 0 }],
    });
    await t.expectStockToAddUp();
  });

  it("48 of 50 arrived: the 2 missing are recorded as lost and everything still adds up", async () => {
    const { warehouse, store, product, soon, late } = await reservedForAStore(50); // SOON 40 + LATE 10
    const shipment = (await ship(warehouse.id, store.id)).json();
    expect(shipment.lines.map((l: { batchCode: string; quantity: number }) => [l.batchCode, l.quantity])).toEqual([
      ["SOON", 40],
      ["LATE", 10],
    ]);
    await dispatch(shipment.id);

    const arrived = await receive(shipment.id, [
      { batchId: late.batchId, received: 8 },
      { batchId: soon.batchId, received: 40 },
    ]);
    expect(arrived.json().lines).toMatchObject([
      { batchCode: "SOON", quantity: 40, received: 40, missing: 0 },
      { batchCode: "LATE", quantity: 10, received: 8, missing: 2 },
    ]);
    // 100 received from the supplier = 50 left in the warehouse + 48 at the store + 2 lost.
    expect(await stockOf(product.id)).toMatchObject({ total: 98, inTransit: 0, lost: 2 });
    await t.expectStockToAddUp();
  });

  it("a store that receives nothing at all: the whole shipment is recorded as lost", async () => {
    const { warehouse, store, product, soon } = await reservedForAStore(5);
    const shipment = (await ship(warehouse.id, store.id)).json();
    await dispatch(shipment.id);
    expect((await receive(shipment.id, [{ batchId: soon.batchId, received: 0 }])).json().status).toBe("RECEIVED");
    expect(await stockOf(product.id)).toMatchObject({ total: 95, lost: 5 });
    await t.expectStockToAddUp();
  });

  it("a second delivery of the same batch adds to the store's shelf", async () => {
    const { warehouse, store, product, soon } = await reservedForAStore(10);
    const first = (await ship(warehouse.id, store.id)).json();
    await dispatch(first.id);
    await receive(first.id, [{ batchId: soon.batchId, received: 10 }]);

    await t.request(store.id, [{ productId: product.id, quantity: 5 }]);
    await t.allocate(warehouse.id, product.id);
    const second = (await ship(warehouse.id, store.id)).json();
    await dispatch(second.id);
    await receive(second.id, [{ batchId: soon.batchId, received: 5 }]);

    const atStore = (await stockOf(product.id)).locations.find((l: { locationId: number }) => l.locationId === store.id);
    expect(atStore.quantity).toBe(15);
    await t.expectStockToAddUp();
  });
});

describe("what goes on a shipment", () => {
  it("everything reserved for that store, across products and requests, and nothing for other stores", async () => {
    const { warehouse, store, product } = await t.basics();
    const other = await t.store("Other store");
    const toner = (await t.post("/products", { sku: `TONER-${product.id}`, name: "Toner" })).json();
    await t.receive(warehouse.id, product.id, "LIP", "2027-12-31", 20);
    await t.receive(warehouse.id, toner.id, "TON", "2027-12-31", 20);
    await t.request(store.id, [{ productId: product.id, quantity: 5 }]);
    await t.request(store.id, [{ productId: toner.id, quantity: 3 }]);
    await t.request(other.id, [{ productId: product.id, quantity: 7 }]);
    await t.allocate(warehouse.id, product.id);
    await t.allocate(warehouse.id, toner.id);

    const mine = (await ship(warehouse.id, store.id)).json();
    expect(mine.lines.map((l: { batchCode: string; quantity: number }) => [l.batchCode, l.quantity]).sort()).toEqual([
      ["LIP", 5],
      ["TON", 3],
    ]);
    const theirs = (await ship(warehouse.id, other.id)).json();
    expect(theirs.lines.map((l: { batchCode: string; quantity: number }) => [l.batchCode, l.quantity])).toEqual([["LIP", 7]]);
    await t.expectStockToAddUp();
  });

  it("two requests from one store that use the same batch become one line", async () => {
    const { warehouse, store, product } = await t.basics();
    await t.receive(warehouse.id, product.id, "ONE", "2027-12-31", 20);
    await t.request(store.id, [{ productId: product.id, quantity: 4 }]);
    await t.request(store.id, [{ productId: product.id, quantity: 6 }]);
    await t.allocate(warehouse.id, product.id);
    const shipment = (await ship(warehouse.id, store.id)).json();
    expect(shipment.lines).toMatchObject([{ batchCode: "ONE", quantity: 10 }]);
  });

  it("nothing reserved, or everything already on a shipment, is a 422", async () => {
    const { warehouse, store } = await reservedForAStore(10);
    expect((await ship(warehouse.id, store.id)).statusCode).toBe(201);
    const again = await ship(warehouse.id, store.id);
    expect(again.statusCode).toBe(422);
    expect(again.json().detail).toContain("allocation");
  });

  it("goes from a warehouse to a store: other combinations are 422, unknown places 404", async () => {
    const { warehouse, store, product } = await t.basics();
    const warehouse2 = (await t.post("/locations", { code: `WH2-${product.id}`, name: "Second DC", kind: "WAREHOUSE" })).json();
    expect((await ship(store.id, store.id)).statusCode).toBe(422);
    expect((await ship(warehouse.id, warehouse2.id)).statusCode).toBe(422);
    expect((await ship(999999, store.id)).statusCode).toBe(404);
    expect((await ship(warehouse.id, 999999)).statusCode).toBe(404);
    expect((await t.get("/shipments/999999")).statusCode).toBe(404);
    expect((await dispatch(999999)).statusCode).toBe(404);
  });
});

describe("steps must happen in order, and only once", () => {
  it("receive before dispatch, dispatch twice, and receive twice are 409s that change nothing", async () => {
    const { warehouse, store, product, soon } = await reservedForAStore(10);
    const shipment = (await ship(warehouse.id, store.id)).json();
    const count = [{ batchId: soon.batchId, received: 10 }];

    expect((await receive(shipment.id, count)).statusCode).toBe(409);
    expect((await dispatch(shipment.id)).statusCode).toBe(200);
    const twice = await dispatch(shipment.id);
    expect(twice.statusCode).toBe(409);
    expect(await stockOf(product.id)).toMatchObject({ total: 90, inTransit: 10 }); // taken off the shelf once, not twice

    expect((await receive(shipment.id, count)).statusCode).toBe(200);
    expect((await receive(shipment.id, count)).statusCode).toBe(409);
    expect(await stockOf(product.id)).toMatchObject({ total: 100, inTransit: 0 }); // put on the store's shelf once
    await t.expectStockToAddUp();
  });
});

describe("the store's count", () => {
  it("must list each batch once, only batches on the shipment, and never more than was sent", async () => {
    const { warehouse, store, product, soon, late } = await reservedForAStore(50);
    const shipment = (await ship(warehouse.id, store.id)).json();
    await dispatch(shipment.id);

    const cases: [unknown[], number][] = [
      [[{ batchId: soon.batchId, received: 40 }], 400], // LATE missing
      [
        [
          { batchId: soon.batchId, received: 40 },
          { batchId: soon.batchId, received: 40 },
          { batchId: late.batchId, received: 10 },
        ],
        400,
      ], // counted twice
      [
        [
          { batchId: soon.batchId, received: 40 },
          { batchId: late.batchId, received: 10 },
          { batchId: 999999, received: 1 },
        ],
        400,
      ], // not on the shipment
      [
        [
          { batchId: soon.batchId, received: 41 },
          { batchId: late.batchId, received: 10 },
        ],
        422,
      ], // more than was sent
      [
        [
          { batchId: soon.batchId, received: -1 },
          { batchId: late.batchId, received: 10 },
        ],
        400,
      ],
      [
        [
          { batchId: soon.batchId, received: "40" },
          { batchId: late.batchId, received: 10 },
        ],
        400,
      ],
      [[], 400],
    ];
    for (const [lines, status] of cases) {
      expect((await receive(shipment.id, lines)).statusCode, JSON.stringify(lines)).toBe(status);
    }
    // None of the bad counts changed anything.
    expect((await t.get(`/shipments/${shipment.id}`)).json().status).toBe("IN_TRANSIT");
    expect(await stockOf(product.id)).toMatchObject({ total: 50, inTransit: 50, lost: 0 });
    await t.expectStockToAddUp();
  });
});

describe("the audit", () => {
  it("notices a shipment that left without a dispatch record", async () => {
    const { warehouse, store } = await reservedForAStore(10);
    const shipment = (await ship(warehouse.id, store.id)).json();
    await dispatch(shipment.id);

    const db = await t.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("DELETE FROM movements WHERE shipment_id = $1 AND kind = 'DISPATCH'", [shipment.id]);
      const result = await audit(db);
      expect(result.ok).toBe(false);
      expect(result.problems.some((p) => p.includes("on the road but movements say 0"))).toBe(true);
      expect(result.problems.some((p) => p.includes(`location ${warehouse.id}`) && p.includes("on the shelf but movements say"))).toBe(true);
      await db.query("ROLLBACK");
    } finally {
      db.release();
    }
    await t.expectStockToAddUp();
  });

  it("the database refuses a shipment whose status and timestamps disagree", async () => {
    const { warehouse, store } = await reservedForAStore(10);
    const shipment = (await ship(warehouse.id, store.id)).json();
    await expect(t.pool.query("UPDATE shipments SET status = 'IN_TRANSIT' WHERE id = $1", [shipment.id])).rejects.toMatchObject({
      code: "23514",
    });
  });
});
