import { buildApp } from "./app.js";
import { todayInJakarta } from "./dates.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";

// Settings come from the environment (like Laravel's .env), so no password is in the code.
const minShelfLifeDays = Number(process.env.MIN_SHELF_LIFE_DAYS ?? 90);
if (!Number.isInteger(minShelfLifeDays) || minShelfLifeDays < 0) {
  // Checked at startup, so a typo in the setting stops the server instead of breaking picking later.
  throw new Error(`MIN_SHELF_LIFE_DAYS must be a whole number, 0 or more, got "${process.env.MIN_SHELF_LIFE_DAYS}"`);
}

const pool = createPool(process.env.DATABASE_URL ?? "postgres://postgres@localhost:5432/stock", { lockTimeoutMs: 5000 });
const applied = await migrate(pool);
const app = buildApp({ pool, today: () => todayInJakarta(), minShelfLifeDays }, { logger: true });
if (applied.length > 0) app.log.info({ applied }, "migrations applied");

// On Ctrl+C or a stop signal from the host: finish the requests in flight, then close the pool.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.log.info(`${signal} received, shutting down`);
    void app
      .close()
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}

await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });
