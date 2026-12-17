import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { findMismatches } from "../audit/reconcile.js";

/** GET /audit/stock: does every unit still add up? Useful for monitoring, not just tests. */
export function auditRoutes(app: FastifyInstance, { pool }: Deps): void {
  app.get("/audit/stock", async () => {
    const mismatches = await findMismatches(pool);
    return { ok: mismatches.length === 0, mismatches };
  });
}
