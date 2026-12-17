import type { Pool, PoolClient } from "../db/pool.js";

export interface Mismatch {
  batchId: number;
  received: number;
  onHand: number;
  inMovements: number;
}

/**
 * The rule that must hold after every operation: for each batch, the units received equal the
 * units sitting somewhere now, and both agree with the movement history. (Later steps add
 * "in transit" and "lost" to the right-hand side.) Returns every batch that breaks the rule.
 */
export async function findMismatches(db: Pool | PoolClient): Promise<Mismatch[]> {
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
