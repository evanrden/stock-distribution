import type { Pool, PoolClient } from "../db/pool.js";

type Db = Pool | PoolClient;

/** A batch whose units don't add up: received from the supplier <> on shelves + on the road + lost. */
export interface Mismatch {
  batchId: number;
  received: number;
  onHand: number;
  inTransit: number;
  lost: number;
}

export interface Audit {
  ok: boolean;
  mismatches: Mismatch[];
  /** Places where the current numbers disagree with the movement history or the reservations. */
  problems: string[];
}

/** Runs every check. `ok` is true only when nothing is wrong anywhere. */
export async function audit(db: Db): Promise<Audit> {
  const { mismatches, problems: history } = await checkBatches(db);
  const problems = [...history, ...(await checkShelves(db)), ...(await checkReservations(db))];
  return { ok: mismatches.length === 0 && problems.length === 0, mismatches, problems };
}

export async function findMismatches(db: Db): Promise<Mismatch[]> {
  return (await checkBatches(db)).mismatches;
}

/**
 * Per batch, the rule that must always hold:
 *   received from the supplier = on shelves (any location) + on the road + lost
 * and the movement history must tell the same story for each part.
 */
async function checkBatches(db: Db): Promise<{ mismatches: Mismatch[]; problems: string[] }> {
  const { rows } = await db.query<{
    batch_id: number;
    received: number;
    on_hand: number;
    in_transit: number;
    lost: number;
    receipts: number;
    dispatched: number;
    delivered: number;
    lost_moves: number;
  }>(
    `SELECT b.id AS batch_id,
            b.received_quantity AS received,
            coalesce(st.on_hand, 0) AS on_hand,
            coalesce(sh.in_transit, 0) AS in_transit,
            coalesce(sh.lost, 0) AS lost,
            coalesce(mv.receipts, 0) AS receipts,
            coalesce(mv.dispatched, 0) AS dispatched,
            coalesce(mv.delivered, 0) AS delivered,
            coalesce(mv.lost_moves, 0) AS lost_moves
     FROM batches b
     LEFT JOIN (SELECT batch_id, sum(quantity) AS on_hand FROM stock GROUP BY batch_id) st ON st.batch_id = b.id
     LEFT JOIN (SELECT sl.batch_id,
                       sum(sl.quantity) FILTER (WHERE s.status = 'IN_TRANSIT') AS in_transit,
                       sum(sl.quantity - sl.received) FILTER (WHERE s.status = 'RECEIVED') AS lost
                FROM shipment_lines sl JOIN shipments s ON s.id = sl.shipment_id
                GROUP BY sl.batch_id) sh ON sh.batch_id = b.id
     LEFT JOIN (SELECT batch_id,
                       sum(quantity) FILTER (WHERE kind = 'RECEIPT') AS receipts,
                       sum(quantity) FILTER (WHERE kind = 'DISPATCH') AS dispatched,
                       sum(quantity) FILTER (WHERE kind = 'DELIVERY') AS delivered,
                       sum(quantity) FILTER (WHERE kind = 'LOSS') AS lost_moves
                FROM movements GROUP BY batch_id) mv ON mv.batch_id = b.id
     ORDER BY b.id`,
  );

  const mismatches: Mismatch[] = [];
  const problems: string[] = [];
  for (const r of rows) {
    if (r.received !== r.on_hand + r.in_transit + r.lost) {
      mismatches.push({ batchId: r.batch_id, received: r.received, onHand: r.on_hand, inTransit: r.in_transit, lost: r.lost });
    }
    if (r.receipts !== r.received) {
      problems.push(`batch ${r.batch_id}: ${r.received} received but ${r.receipts} in receipt movements`);
    }
    if (r.dispatched - r.delivered - r.lost_moves !== r.in_transit) {
      problems.push(`batch ${r.batch_id}: ${r.in_transit} on the road but movements say ${r.dispatched - r.delivered - r.lost_moves}`);
    }
    if (r.lost_moves !== r.lost) {
      problems.push(`batch ${r.batch_id}: ${r.lost} lost on shipments but ${r.lost_moves} in loss movements`);
    }
  }
  return { mismatches, problems };
}

/** Every shelf (location + batch) must hold exactly what its movements put there minus what they took. */
async function checkShelves(db: Db): Promise<string[]> {
  const { rows } = await db.query<{ location_id: number; batch_id: number; actual: number; expected: number }>(
    `WITH flows AS (
         SELECT to_location_id AS location_id, batch_id, quantity AS delta
         FROM movements WHERE kind IN ('RECEIPT', 'DELIVERY')
         UNION ALL
         SELECT from_location_id, batch_id, -quantity
         FROM movements WHERE kind = 'DISPATCH'
     ), expected AS (
         SELECT location_id, batch_id, sum(delta) AS quantity FROM flows GROUP BY location_id, batch_id
     )
     SELECT coalesce(s.location_id, e.location_id) AS location_id,
            coalesce(s.batch_id, e.batch_id) AS batch_id,
            coalesce(s.quantity, 0) AS actual,
            coalesce(e.quantity, 0) AS expected
     FROM stock s
     FULL JOIN expected e ON e.location_id = s.location_id AND e.batch_id = s.batch_id
     WHERE coalesce(s.quantity, 0) <> coalesce(e.quantity, 0)
     ORDER BY 1, 2`,
  );
  return rows.map((r) => `location ${r.location_id} batch ${r.batch_id}: ${r.actual} on the shelf but movements say ${r.expected}`);
}

/**
 * The reserved count on each shelf equals its open reservations, and each allocated request
 * line has reservations for exactly the amount it was given.
 */
async function checkReservations(db: Db): Promise<string[]> {
  const shelves = await db.query<{ location_id: number; batch_id: number; reserved: number; in_reservations: number }>(
    `SELECT s.location_id, s.batch_id, s.reserved, coalesce(r.total, 0) AS in_reservations
     FROM stock s
     LEFT JOIN (SELECT location_id, batch_id, sum(quantity) AS total
                FROM reservations WHERE status = 'RESERVED'
                GROUP BY location_id, batch_id) r USING (location_id, batch_id)
     WHERE s.reserved <> coalesce(r.total, 0)
     ORDER BY s.location_id, s.batch_id`,
  );
  const lines = await db.query<{ id: number; allocated: number | null; in_reservations: number }>(
    `SELECT rl.id, rl.allocated, coalesce(sum(r.quantity), 0) AS in_reservations
     FROM request_lines rl
     LEFT JOIN reservations r ON r.request_line_id = rl.id AND r.status <> 'RELEASED'
     GROUP BY rl.id
     HAVING coalesce(rl.allocated, 0) <> coalesce(sum(r.quantity), 0)
     ORDER BY rl.id`,
  );
  return [
    ...shelves.rows.map(
      (r) => `location ${r.location_id} batch ${r.batch_id}: ${r.reserved} marked reserved, ${r.in_reservations} in reservations`,
    ),
    ...lines.rows.map((r) => `request line ${r.id}: ${r.allocated ?? 0} allocated, ${r.in_reservations} in reservations`),
  ];
}
