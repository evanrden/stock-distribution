import type { Pool, PoolClient } from "./pool.js";

/**
 * Runs `work` inside one database transaction: every write commits together, or none do
 * (Laravel's DB::transaction).
 */
export async function inTransaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

/**
 * Runs several reads against one snapshot of the database (REPEATABLE READ, read only), so a
 * change committed halfway through can't make one answer mix "before" and "after". Without it,
 * a view that reads the shelves and then the road can count a unit that was just dispatched in
 * both places.
 */
export async function inSnapshot<T>(pool: Pool, read: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await read(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}
