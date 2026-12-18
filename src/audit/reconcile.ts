import type { Pool, PoolClient } from "../db/pool.js";

type Db = Pool | PoolClient;

export interface Mismatch {
  batchId: number;
  received: number;
  onHand: number;
  inMovements: number;
}

export interface Audit {
  ok: boolean;
  /** Batches whose units don't add up. */
  mismatches: Mismatch[];
  /** Reservations that don't match the reserved counts or the allocated amounts. */
  reservationProblems: string[];
}

/** Runs every check. `ok` is true only when nothing is wrong anywhere. */
export async function audit(db: Db): Promise<Audit> {
  const mismatches = await findMismatches(db);
  const reservationProblems = await findReservationProblems(db);
  return { ok: mismatches.length === 0 && reservationProblems.length === 0, mismatches, reservationProblems };
}

/**
 * The rule that must hold after every operation: for each batch, the units received equal the
 * units sitting somewhere now, and both agree with the movement history. (Later steps add
 * "in transit" and "lost" to the right-hand side.) Returns every batch that breaks the rule.
 */
export async function findMismatches(db: Db): Promise<Mismatch[]> {
  const { rows } = await db.query<{ batch_id: number; received: number; on_hand: number; in_movements: number }>(
    `SELECT b.id AS batch_id,
            b.received_quantity AS received,
            coalesce((SELECT sum(s.quantity) FROM stock s WHERE s.batch_id = b.id), 0) AS on_hand,
            coalesce((SELECT sum(m.quantity) FROM movements m WHERE m.batch_id = b.id AND m.kind = 'RECEIPT'), 0) AS in_movements
     FROM batches b
     ORDER BY b.id`,
  );
  return rows
    .filter((r) => r.received !== r.on_hand || r.received !== r.in_movements)
    .map((r) => ({ batchId: r.batch_id, received: r.received, onHand: r.on_hand, inMovements: r.in_movements }));
}

/**
 * Two more rules: the reserved count on each shelf equals its open reservations, and each
 * allocated request line has reservations for exactly the amount it was given.
 */
export async function findReservationProblems(db: Db): Promise<string[]> {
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
     LEFT JOIN reservations r ON r.request_line_id = rl.id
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
