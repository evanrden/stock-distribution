import { addDays, type IsoDate } from "../dates.js";
import type { Pool, PoolClient } from "../db/pool.js";
import { conflict, HttpError, notAllowed, notFound } from "../errors.js";

type Status = "PICKED" | "IN_TRANSIT" | "RECEIVED" | "CANCELLED";

/**
 * PICKED: gathers everything reserved for `storeId` at `warehouseId` that isn't on a shipment
 * yet into one new shipment. Nothing moves; the units stay reserved in the warehouse.
 */
export async function createShipment(db: PoolClient, warehouseId: number, storeId: number): Promise<number> {
  const places = await db.query<{ id: number; kind: string }>("SELECT id, kind FROM locations WHERE id = ANY($1::int[])", [
    [warehouseId, storeId],
  ]);
  const from = places.rows.find((p) => p.id === warehouseId);
  const to = places.rows.find((p) => p.id === storeId);
  if (!from) throw notFound(`location ${warehouseId} does not exist`);
  if (!to) throw notFound(`location ${storeId} does not exist`);
  if (from.kind !== "WAREHOUSE") throw notAllowed("a shipment leaves from a warehouse");
  if (to.kind !== "STORE") throw notAllowed("a shipment goes to a store");

  // FOR UPDATE: if two people press "create shipment" at once, the second waits here, then
  // finds these reservations already taken (shipment_id is set) and gets nothing.
  const reserved = await db.query<{ id: number }>(
    `SELECT r.id
     FROM reservations r
     JOIN request_lines rl ON rl.id = r.request_line_id
     JOIN store_requests sr ON sr.id = rl.request_id
     WHERE r.location_id = $1 AND sr.store_id = $2 AND r.status = 'RESERVED' AND r.shipment_id IS NULL
     ORDER BY r.id
     FOR UPDATE OF r`,
    [warehouseId, storeId],
  );
  if (reserved.rows.length === 0) {
    throw notAllowed("nothing is reserved for this store that isn't already on a shipment; run an allocation first");
  }

  const created = await db.query<{ id: number }>(
    "INSERT INTO shipments (from_location_id, to_location_id, status) VALUES ($1, $2, 'PICKED') RETURNING id",
    [warehouseId, storeId],
  );
  const shipmentId = created.rows[0]!.id;
  await db.query("UPDATE reservations SET shipment_id = $1 WHERE id = ANY($2::int[])", [shipmentId, reserved.rows.map((r) => r.id)]);
  // Several reservations can use the same batch (two requests from one store): one line per batch.
  await db.query(
    `INSERT INTO shipment_lines (shipment_id, batch_id, quantity)
     SELECT $1, batch_id, sum(quantity) FROM reservations WHERE shipment_id = $1 GROUP BY batch_id`,
    [shipmentId],
  );
  return shipmentId;
}

/**
 * IN_TRANSIT: the units leave the warehouse shelf and are on the road.
 *
 * Shelf life is checked again here: a batch that was fine when it was allocated can fall under
 * the minimum while the shipment waits to leave, and the store couldn't sell it.
 */
/** Returns the number of units that left the warehouse. */
export async function dispatchShipment(db: PoolClient, shipmentId: number, today: IsoDate, minShelfLifeDays: number): Promise<number> {
  const shipment = await lockShipment(db, shipmentId);
  if (shipment.status !== "PICKED") {
    throw conflict(`shipment ${shipmentId} is ${shipment.status.toLowerCase().replace("_", " ")}, so it can't be dispatched`);
  }
  const tooShort = await db.query<{ batch_code: string; expires_on: string }>(
    `SELECT b.batch_code, b.expires_on
     FROM shipment_lines sl JOIN batches b ON b.id = sl.batch_id
     WHERE sl.shipment_id = $1 AND b.expires_on <= $2
     ORDER BY b.expires_on, b.id`,
    [shipmentId, addDays(today, minShelfLifeDays)],
  );
  if (tooShort.rows.length > 0) {
    const batches = tooShort.rows.map((b) => `${b.batch_code} (expires ${b.expires_on})`).join(", ");
    throw notAllowed(
      `batch ${batches} now has under ${minShelfLifeDays} days left; cancel this shipment (POST /shipments/${shipmentId}/cancel) and allocate again`,
    );
  }
  const lines = await db.query<{ batch_id: number; quantity: number }>(
    "SELECT batch_id, quantity FROM shipment_lines WHERE shipment_id = $1 ORDER BY batch_id",
    [shipmentId],
  );
  for (const line of lines.rows) {
    // Taken off the shelf and out of "reserved" together; the CHECKs refuse anything below 0.
    await db.query("UPDATE stock SET quantity = quantity - $3, reserved = reserved - $3 WHERE location_id = $1 AND batch_id = $2", [
      shipment.from_location_id,
      line.batch_id,
      line.quantity,
    ]);
    await recordMovement(db, "DISPATCH", shipment, line.batch_id, line.quantity);
  }
  await db.query("UPDATE reservations SET status = 'SHIPPED' WHERE shipment_id = $1", [shipmentId]);
  await db.query("UPDATE shipments SET status = 'IN_TRANSIT', dispatched_at = now() WHERE id = $1", [shipmentId]);
  return lines.rows.reduce((sum, line) => sum + line.quantity, 0);
}

export interface Count {
  batchId: number;
  received: number;
}

/**
 * RECEIVED: the store reports how many units of each batch arrived. They go onto the store's
 * shelf; anything short is recorded as lost, so every unit is still accounted for.
 */
/** Returns how many units reached the store's shelf and how many were recorded as lost. */
export async function receiveShipment(
  db: PoolClient,
  shipmentId: number,
  counts: readonly Count[],
): Promise<{ delivered: number; lost: number }> {
  const shipment = await lockShipment(db, shipmentId);
  if (shipment.status === "PICKED") throw conflict(`shipment ${shipmentId} has not been dispatched yet`);
  if (shipment.status === "RECEIVED") throw conflict(`shipment ${shipmentId} has already been received`);

  const lines = await db.query<{ batch_id: number; quantity: number }>(
    "SELECT batch_id, quantity FROM shipment_lines WHERE shipment_id = $1 ORDER BY batch_id",
    [shipmentId],
  );

  // Check the whole count before changing anything.
  const counted = new Map<number, number>();
  for (const c of counts) {
    if (counted.has(c.batchId)) throw new HttpError(400, `batch ${c.batchId} is counted twice`);
    if (!lines.rows.some((l) => l.batch_id === c.batchId)) throw new HttpError(400, `batch ${c.batchId} is not on this shipment`);
    counted.set(c.batchId, c.received);
  }
  for (const line of lines.rows) {
    const received = counted.get(line.batch_id);
    if (received === undefined) throw new HttpError(400, `the count for batch ${line.batch_id} is missing`);
    if (received > line.quantity) {
      throw notAllowed(`batch ${line.batch_id}: ${received} counted but only ${line.quantity} were sent; please count again`);
    }
  }

  const total = { delivered: 0, lost: 0 };
  for (const line of lines.rows) {
    const received = counted.get(line.batch_id)!;
    const lost = line.quantity - received;
    total.delivered += received;
    total.lost += lost;
    if (received > 0) {
      await db.query(
        `INSERT INTO stock (location_id, batch_id, quantity) VALUES ($1, $2, $3)
         ON CONFLICT (location_id, batch_id) DO UPDATE SET quantity = stock.quantity + EXCLUDED.quantity`,
        [shipment.to_location_id, line.batch_id, received],
      );
      await recordMovement(db, "DELIVERY", shipment, line.batch_id, received);
    }
    if (lost > 0) {
      await recordMovement(db, "LOSS", shipment, line.batch_id, lost);
    }
    await db.query("UPDATE shipment_lines SET received = $3 WHERE shipment_id = $1 AND batch_id = $2", [shipmentId, line.batch_id, received]);
  }
  await db.query("UPDATE shipments SET status = 'RECEIVED', received_at = now() WHERE id = $1", [shipmentId]);
  return total;
}

/**
 * CANCELLED: a picked shipment that won't leave. Nothing has moved yet, so its reservations are
 * simply released: the units become free stock again, and each request line keeps only what is
 * still reserved for it. The store can ask again for what it didn't get.
 */
export async function cancelShipment(db: PoolClient, shipmentId: number): Promise<void> {
  const shipment = await lockShipment(db, shipmentId);
  if (shipment.status !== "PICKED") {
    throw conflict(`shipment ${shipmentId} is ${shipment.status.toLowerCase().replace("_", " ")}; only a picked shipment can be cancelled`);
  }
  // Shelves in batch id order, the same order as dispatch and allocation (no deadlocks).
  const reservations = await db.query<{ id: number; request_line_id: number; batch_id: number; quantity: number }>(
    `SELECT id, request_line_id, batch_id, quantity FROM reservations
     WHERE shipment_id = $1 AND status = 'RESERVED'
     ORDER BY batch_id, id`,
    [shipmentId],
  );
  for (const r of reservations.rows) {
    await db.query("UPDATE stock SET reserved = reserved - $3 WHERE location_id = $1 AND batch_id = $2", [
      shipment.from_location_id,
      r.batch_id,
      r.quantity,
    ]);
    await db.query("UPDATE request_lines SET allocated = allocated - $2 WHERE id = $1", [r.request_line_id, r.quantity]);
  }
  await db.query("UPDATE reservations SET status = 'RELEASED' WHERE shipment_id = $1 AND status = 'RESERVED'", [shipmentId]);
  await db.query("UPDATE shipments SET status = 'CANCELLED', cancelled_at = now() WHERE id = $1", [shipmentId]);
}

interface LockedShipment {
  id: number;
  status: Status;
  from_location_id: number;
  to_location_id: number;
}

/** Locks the shipment row, so two dispatches (or two receipts) of it can't run at the same time. */
async function lockShipment(db: PoolClient, shipmentId: number): Promise<LockedShipment> {
  const { rows } = await db.query<LockedShipment>(
    "SELECT id, status, from_location_id, to_location_id FROM shipments WHERE id = $1 FOR UPDATE",
    [shipmentId],
  );
  if (!rows[0]) throw notFound(`shipment ${shipmentId} does not exist`);
  return rows[0];
}

async function recordMovement(db: PoolClient, kind: string, shipment: LockedShipment, batchId: number, quantity: number) {
  await db.query(
    `INSERT INTO movements (kind, batch_id, from_location_id, to_location_id, quantity, shipment_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [kind, batchId, shipment.from_location_id, shipment.to_location_id, quantity, shipment.id],
  );
}

/** A shipment with its lines, in two queries. */
export async function loadShipment(db: Pool | PoolClient, shipmentId: number) {
  const head = await db.query<{
    id: number;
    status: Status;
    from_id: number;
    from_code: string;
    to_id: number;
    to_code: string;
    created_at: Date;
    dispatched_at: Date | null;
    received_at: Date | null;
    cancelled_at: Date | null;
  }>(
    `SELECT s.id, s.status, f.id AS from_id, f.code AS from_code, t.id AS to_id, t.code AS to_code,
            s.created_at, s.dispatched_at, s.received_at, s.cancelled_at
     FROM shipments s
     JOIN locations f ON f.id = s.from_location_id
     JOIN locations t ON t.id = s.to_location_id
     WHERE s.id = $1`,
    [shipmentId],
  );
  const s = head.rows[0];
  if (!s) return undefined;

  const lines = await db.query<{ batch_id: number; sku: string; batch_code: string; expires_on: string; quantity: number; received: number | null }>(
    `SELECT sl.batch_id, p.sku, b.batch_code, b.expires_on, sl.quantity, sl.received
     FROM shipment_lines sl
     JOIN batches b ON b.id = sl.batch_id
     JOIN products p ON p.id = b.product_id
     WHERE sl.shipment_id = $1
     ORDER BY p.sku, b.expires_on, sl.batch_id`,
    [shipmentId],
  );
  return {
    id: s.id,
    status: s.status,
    from: { locationId: s.from_id, code: s.from_code },
    to: { locationId: s.to_id, code: s.to_code },
    createdAt: s.created_at,
    dispatchedAt: s.dispatched_at,
    receivedAt: s.received_at,
    cancelledAt: s.cancelled_at,
    lines: lines.rows.map((l) => ({
      batchId: l.batch_id,
      sku: l.sku,
      batchCode: l.batch_code,
      expiresOn: l.expires_on,
      quantity: l.quantity,
      received: l.received,
      missing: l.received === null ? null : l.quantity - l.received,
    })),
  };
}
