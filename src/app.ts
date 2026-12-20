import Fastify, { type FastifyInstance } from "fastify";
import type { IsoDate } from "./dates.js";
import { POOL_TIMEOUT_MESSAGE, type Pool } from "./db/pool.js";
import { HttpError, pgErrorCode, problem } from "./errors.js";
import { createMetrics, type Metrics } from "./metrics.js";
import { auditRoutes } from "./routes/audit.js";
import { catalogRoutes } from "./routes/catalog.js";
import { healthRoutes } from "./routes/health.js";
import { metricsRoutes } from "./routes/metrics.js";
import { receiptRoutes } from "./routes/receipts.js";
import { requestRoutes } from "./routes/requests.js";
import { shipmentRoutes } from "./routes/shipments.js";
import { stockRoutes } from "./routes/stock.js";

const TITLES: Record<number, string> = {
  400: "Bad Request",
  404: "Not Found",
  409: "Conflict",
  413: "Content Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
};

export interface Deps {
  pool: Pool;
  /** "Today" for business rules (expiry checks). Tests replace it with a fixed day. */
  today: () => IsoDate;
  /** A batch is only shipped if it is still good this many days after it leaves. */
  minShelfLifeDays: number;
}

/** What the routes get: the deps plus this app's metrics. */
export type RouteDeps = Deps & { metrics: Metrics };

export interface AppOptions {
  logger?: boolean;
  /** Tests can collect warnings and errors here (one JSON line each). */
  logStream?: { write(line: string): void };
}

export function buildApp(deps: Deps, options: AppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logStream ? { level: "warn", stream: options.logStream } : (options.logger ?? false),
    ajv: {
      customOptions: {
        // Fastify's default is to "coerce": {"quantity": "50"} becomes 50 and 2.5 can slip into an
        // integer field. For stock counts that guessing hides client bugs, so types must match exactly.
        coerceTypes: false,
        // ...and unknown fields are an error instead of being dropped without a word.
        removeAdditional: false,
      },
    },
  });

  const metrics = createMetrics(deps.pool);
  app.addHook("onClose", async () => metrics.close());
  metricsRoutes(app, metrics);

  app.setErrorHandler((error, request, reply) => {
    const send = (status: number, title: string, detail: string) =>
      reply.status(status).type("application/problem+json").send(problem(status, title, detail));

    if (error instanceof HttpError) {
      return send(error.status, TITLES[error.status] ?? "Error", error.message);
    }
    if (error instanceof Error && "validation" in error && error.validation) {
      return send(400, "Bad Request", error.message);
    }
    // 55P03: waited longer than lock_timeout for a locked row. 40P01: Postgres broke a deadlock by
    // cancelling this transaction. Either way nothing was saved, so trying again is safe.
    // Also: every connection was busy for longer than the connection timeout.
    const busy = error instanceof Error && error.message === POOL_TIMEOUT_MESSAGE;
    if (busy || pgErrorCode(error) === "55P03" || pgErrorCode(error) === "40P01") {
      metrics.retryable.inc({ reason: busy ? "pool_busy" : pgErrorCode(error) === "40P01" ? "deadlock" : "lock_timeout" });
      return reply
        .status(503)
        .header("retry-after", "1")
        .type("application/problem+json")
        .send(problem(503, "Service Unavailable", "the stock is busy with another operation; nothing was saved, please try again", { retryable: true }));
    }
    if (pgErrorCode(error) === "23505") {
      return send(409, "Conflict", "That already exists");
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      // e.g. a body that isn't valid JSON
      return send(status, TITLES[status] ?? "Bad Request", (error as Error).message);
    }
    request.log.error(error);
    return send(500, "Internal Server Error", "Something went wrong");
  });

  app.setNotFoundHandler((request, reply) =>
    reply
      .status(404)
      .type("application/problem+json")
      .send(problem(404, "Not Found", `there is no ${request.method} ${request.url.split("?")[0]}`)),
  );

  const routeDeps: RouteDeps = { ...deps, metrics };
  healthRoutes(app, routeDeps);
  catalogRoutes(app, routeDeps);
  receiptRoutes(app, routeDeps);
  stockRoutes(app, routeDeps);
  requestRoutes(app, routeDeps);
  shipmentRoutes(app, routeDeps);
  auditRoutes(app, routeDeps);
  return app;
}
