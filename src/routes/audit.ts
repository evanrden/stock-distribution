import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { audit } from "../audit/reconcile.js";
import { inSnapshot } from "../db/transaction.js";

/** GET /audit/stock: does every unit still add up? Useful for monitoring, not just tests. */
export function auditRoutes(app: FastifyInstance, { pool }: Deps): void {
  // One snapshot: every check looks at the same moment, even while stock keeps moving.
  app.get("/audit/stock", async () => inSnapshot(pool, (db) => audit(db)));
}
