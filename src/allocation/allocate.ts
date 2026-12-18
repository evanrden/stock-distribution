import type { IsoDate } from "../dates.js";
import type { PoolClient } from "../db/pool.js";
import { notAllowed, notFound } from "../errors.js";
import { type Batch, pickFefo, usableQuantity } from "../picking/fefo.js";
import { fairShares } from "./fairShares.js";

export interface AllocationInput {
  warehouseId: number;
  productId: number;
  today: IsoDate;
  minShelfLifeDays: number;
}

export interface AllocatedLine {
  requestId: number;
  lineId: number;
  storeCode: string;
  requested: number;
  allocated: number;
}

export interface AllocationResult {
  warehouseId: number;
  productId: number;
  /** Units that could be shipped before this run (unreserved, enough shelf life left). */
  available: number;
  /** Units asked for by the requests that were waiting. */
  requested: number;
  lines: AllocatedLine[];
}

/**
 * Shares one product's warehouse stock between every request line still waiting for it, then
 * reserves the exact batches for each line (soonest expiry first). Must run inside a transaction:
 * either every line is allocated and every reservation made, or nothing changes.
 */
export async function allocateProduct(db: PoolClient, input: AllocationInput): Promise<AllocationResult> {
  const { warehouseId, productId, today, minShelfLifeDays } = input;

  const warehouse = await db.query<{ kind: string }>("SELECT kind FROM locations WHERE id = $1", [warehouseId]);
  if (warehouse.rows.length === 0) throw notFound(`location ${warehouseId} does not exist`);
  if (warehouse.rows[0]?.kind !== "WAREHOUSE") throw notAllowed("stock is allocated from a warehouse, not a store");
  const product = await db.query("SELECT 1 FROM products WHERE id = $1", [productId]);
  if (product.rows.length === 0) throw notFound(`product ${productId} does not exist`);

  // Two allocation runs for the same product at the same moment would both see the same free
  // units and promise them twice. So this run locks what it is about to change, in a fixed order
  // (lines by id, then stock rows by batch id) so two runs can never wait on each other in a circle:
  //   1. the waiting lines: a second run waits here; when it gets through, Postgres re-checks
  //      "allocated IS NULL" and skips the lines this run already allocated;
  //   2. the warehouse stock rows: read only after the lock, so "reserved" is always current.
  //
  // Waiting lines, oldest first (the order also decides ties and who gets the soonest-expiring batch).
  const waiting = await db.query<{ line_id: number; request_id: number; store_code: string; requested: number }>(
    `SELECT rl.id AS line_id, rl.request_id, l.code AS store_code, rl.requested
     FROM request_lines rl
     JOIN store_requests sr ON sr.id = rl.request_id
     JOIN locations l ON l.id = sr.store_id
     WHERE rl.product_id = $1 AND rl.allocated IS NULL
     ORDER BY rl.id
     FOR UPDATE OF rl`,
    [productId],
  );

  const stock = await db.query<{ batch_id: number; expires_on: string; available: number }>(
    `SELECT s.batch_id, b.expires_on, s.quantity - s.reserved AS available
     FROM stock s
     JOIN batches b ON b.id = s.batch_id
     WHERE s.location_id = $1 AND b.product_id = $2
     ORDER BY s.batch_id
     FOR UPDATE OF s`,
    [warehouseId, productId],
  );
  const batches: Batch[] = stock.rows.map((r) => ({ batchId: r.batch_id, expiresOn: r.expires_on, available: r.available }));
  const available = usableQuantity(batches, today, minShelfLifeDays);

  const shares = fairShares(
    available,
    waiting.rows.map((line) => ({ id: line.line_id, requested: line.requested })),
  );

  const lines: AllocatedLine[] = [];
  for (const [i, line] of waiting.rows.entries()) {
    const allocated = shares[i] ?? 0;
    if (allocated > 0) {
      const { picks, shortfall } = pickFefo(batches, allocated, today, minShelfLifeDays);
      if (shortfall !== 0) {
        // fairShares never hands out more than `available`, so this means a bug, not a user error.
        throw new Error(`line ${line.line_id}: ${shortfall} units allocated but not pickable`);
      }
      for (const pick of picks) {
        await db.query("INSERT INTO reservations (request_line_id, location_id, batch_id, quantity) VALUES ($1, $2, $3, $4)", [
          line.line_id,
          warehouseId,
          pick.batchId,
          pick.quantity,
        ]);
        await db.query("UPDATE stock SET reserved = reserved + $3 WHERE location_id = $1 AND batch_id = $2", [
          warehouseId,
          pick.batchId,
          pick.quantity,
        ]);
        const batch = batches.find((b) => b.batchId === pick.batchId);
        if (batch) batch.available -= pick.quantity;
      }
    }
    await db.query("UPDATE request_lines SET allocated = $2, allocated_at = now() WHERE id = $1", [line.line_id, allocated]);
    lines.push({ requestId: line.request_id, lineId: line.line_id, storeCode: line.store_code, requested: line.requested, allocated });
  }

  return {
    warehouseId,
    productId,
    available,
    requested: waiting.rows.reduce((sum, l) => sum + l.requested, 0),
    lines,
  };
}
