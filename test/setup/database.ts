import EmbeddedPostgres from "embedded-postgres";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { migrate } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

declare module "vitest" {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

/**
 * Runs once before all test files: starts a real PostgreSQL 18 from the embedded-postgres
 * package (no Docker, nothing installed), on a free port so it never clashes with a PostgreSQL
 * already running on 5432, then applies the migrations. Stopped and deleted after the run.
 */
export default async function setup(project: TestProject) {
  const dir = await mkdtemp(join(tmpdir(), "stock-pg-"));
  const port = await freePort();
  const postgres = new EmbeddedPostgres({
    databaseDir: dir,
    port,
    user: "postgres",
    password: "postgres",
    persistent: false,
    onLog: () => {},
  });
  await postgres.initialise();
  await postgres.start();
  await postgres.createDatabase("stock_test");

  const url = `postgres://postgres:postgres@localhost:${port}/stock_test`;
  const pool = createPool(url);
  await migrate(pool);
  await pool.end();
  project.provide("databaseUrl", url);

  return async () => {
    await postgres.stop();
    await rm(dir, { recursive: true, force: true });
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}
