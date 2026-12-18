import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "./pool.js";

const MIGRATIONS = fileURLToPath(new URL("../../migrations", import.meta.url));
const LOCK_ID = 727274; // any fixed number: only one process runs migrations at a time

/**
 * Applies every migrations/*.sql file that hasn't run yet, in name order, each in its own
 * transaction (what `php artisan migrate` does). Applied files are remembered in
 * schema_migrations, so running this again changes nothing.
 */
export async function migrate(pool: Pool, dir: string = MIGRATIONS): Promise<string[]> {
  const db = await pool.connect();
  const applied: string[] = [];
  try {
    // Another server may be migrating right now (two containers starting together). Waiting for it
    // can take longer than the usual lock limit, so lift the limit for this one wait only. The
    // migrations themselves run with the normal limit again: an ALTER TABLE stuck behind live
    // traffic would otherwise queue every request behind it.
    await db.query("SET lock_timeout = 0");
    await db.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await db.query("RESET lock_timeout");
    await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
                      name text PRIMARY KEY,
                      applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await db.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(join(dir, file), "utf8");
      await db.query("BEGIN");
      try {
        await db.query(sql);
        await db.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await db.query("COMMIT");
        applied.push(file);
      } catch (error) {
        await db.query("ROLLBACK");
        throw new Error(`migration ${file} failed`, { cause: error });
      }
    }
    return applied;
  } finally {
    await db.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    db.release();
  }
}
