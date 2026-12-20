import client from "prom-client";
import { audit } from "./audit/reconcile.js";
import type { Pool } from "./db/pool.js";
import { inSnapshot } from "./db/transaction.js";

/**
 * Numbers for Prometheus, served at GET /metrics.
 *
 * Two kinds:
 * - counters that only go up (requests, units moved). Prometheus turns them into rates, e.g.
 *   "units dispatched per minute". Movement counters are increased only after the database
 *   commit, so work that was rolled back is never counted.
 * - gauges read from the database at the moment Prometheus asks (units on shelves, in transit,
 *   whether the audit passes). Those come from the data itself, so they can't drift from it.
 *
 * Each app gets its own registry instead of prom-client's global one, so tests can build many
 * apps in one process without "metric already registered" errors.
 */
export type Movement = "received" | "dispatched" | "delivered" | "lost";
export type RetryReason = "lock_timeout" | "deadlock" | "pool_busy";

export interface Metrics {
  registry: client.Registry;
  httpRequests: client.Counter<"method" | "route" | "status">;
  httpDuration: client.Histogram<"method" | "route">;
  retryable: client.Counter<"reason">;
  unitsMoved: client.Counter<"movement">;
}

export function createMetrics(pool: Pool): Metrics {
  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry, prefix: "stock_" }); // memory, CPU, event loop lag

  const httpRequests = new client.Counter({
    name: "stock_http_requests_total",
    help: "HTTP requests answered, by route template (not the raw URL) and status",
    labelNames: ["method", "route", "status"] as const,
    registers: [registry],
  });
  const httpDuration = new client.Histogram({
    name: "stock_http_request_duration_seconds",
    help: "Time to answer an HTTP request",
    labelNames: ["method", "route"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  });
  const retryable = new client.Counter({
    name: "stock_retryable_errors_total",
    help: "Requests answered 503 'retry': a lock waited too long, a deadlock, or no free database connection",
    labelNames: ["reason"] as const,
    registers: [registry],
  });
  const unitsMoved = new client.Counter({
    name: "stock_units_moved_total",
    help: "Units received from suppliers, dispatched, delivered to stores, or lost on the way (counted after commit)",
    labelNames: ["movement"] as const,
    registers: [registry],
  });
  // Start every series at 0, so dashboards and alerts see "0" rather than "no data".
  for (const reason of ["lock_timeout", "deadlock", "pool_busy"] as const) retryable.labels(reason).inc(0);
  for (const movement of ["received", "dispatched", "delivered", "lost"] as const) unitsMoved.labels(movement).inc(0);

  new client.Gauge({
    name: "stock_db_pool_connections",
    help: "Database connections: open, idle, and requests waiting for one",
    labelNames: ["state"] as const,
    registers: [registry],
    collect() {
      this.set({ state: "open" }, pool.totalCount);
      this.set({ state: "idle" }, pool.idleCount);
      this.set({ state: "waiting" }, pool.waitingCount);
    },
  });

  new client.Gauge({
    name: "stock_units",
    help: "Units right now: on shelves (warehouses and stores), reserved for a store, and on the road",
    labelNames: ["state"] as const,
    registers: [registry],
    async collect() {
      const { rows } = await pool.query<{ on_shelf: number; reserved: number; in_transit: number }>(
        `SELECT (SELECT coalesce(sum(quantity), 0) FROM stock) AS on_shelf,
                (SELECT coalesce(sum(reserved), 0) FROM stock) AS reserved,
                (SELECT coalesce(sum(sl.quantity), 0) FROM shipment_lines sl
                   JOIN shipments s ON s.id = sl.shipment_id WHERE s.status = 'IN_TRANSIT') AS in_transit`,
      );
      const r = rows[0]!;
      this.set({ state: "on_shelf" }, r.on_shelf);
      this.set({ state: "reserved" }, r.reserved);
      this.set({ state: "in_transit" }, r.in_transit);
    },
  });

  new client.Gauge({
    name: "stock_audit_ok",
    help: "1 when every unit adds up (the same checks as GET /audit/stock), 0 when something doesn't",
    registers: [registry],
    async collect() {
      this.set((await inSnapshot(pool, (db) => audit(db))).ok ? 1 : 0);
    },
  });

  return { registry, httpRequests, httpDuration, retryable, unitsMoved };
}
