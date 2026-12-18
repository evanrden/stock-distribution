import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { problem } from "../errors.js";

/**
 * GET /health: 200 only when the database answers. Docker (and Kubernetes) call this to know when
 * the app is ready for traffic and to restart it if it stops answering.
 */
export function healthRoutes(app: FastifyInstance, { pool }: Deps): void {
  app.get("/health", async (request, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ok" };
    } catch (error) {
      request.log.warn({ err: error }, "health check: database not reachable");
      return reply.status(503).type("application/problem+json").send(problem(503, "Service Unavailable", "the database is not reachable"));
    }
  });
}
