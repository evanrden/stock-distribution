/**
 * npm run db: a PostgreSQL for trying the API locally, with nothing to install.
 *
 * Starts the same embedded PostgreSQL the tests use, on port 5433 (so it never clashes with a
 * PostgreSQL already on 5432), keeps its data in ./.pg-local between runs, and prints the
 * DATABASE_URL to give `npm start`. Ctrl+C stops it.
 */
import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const port = Number(process.env.LOCAL_DB_PORT ?? 5433);
const dir = fileURLToPath(new URL("../.pg-local", import.meta.url));
const firstRun = !existsSync(dir);

const postgres = new EmbeddedPostgres({
  databaseDir: dir,
  port,
  user: "postgres",
  password: "postgres",
  persistent: true,
  onLog: () => {},
});

if (firstRun) await postgres.initialise();
await postgres.start();

const admin = new pg.Client({ connectionString: `postgres://postgres:postgres@localhost:${port}/postgres` });
await admin.connect();
const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'stock'");
if (exists.rows.length === 0) await admin.query("CREATE DATABASE stock");
await admin.end();

console.log(`PostgreSQL is running. In another terminal:\n  DATABASE_URL=postgres://postgres:postgres@localhost:${port}/stock npm start`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    if (stopping) return;
    stopping = true;
    void postgres.stop().then(() => process.exit(0));
  });
}
