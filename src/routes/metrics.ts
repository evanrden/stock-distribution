import type { FastifyInstance } from "fastify";
import type { Metrics } from "../metrics.js";

/**
 * Records every answer in the HTTP metrics, and serves GET /metrics for Prometheus.
 *
 * The route label is the route template ("/shipments/:id/dispatch"), never the raw URL: with
 * raw URLs every shipment id would become its own series and Prometheus's memory would grow
 * without end. Unknown URLs all share one label, "unmatched", for the same reason.
 */
export function metricsRoutes(app: FastifyInstance, metrics: Metrics): void {
  app.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url ?? "unmatched";
    if (route === "/metrics") return;
    const labels = { method: request.method, route };
    metrics.httpRequests.inc({ ...labels, status: String(reply.statusCode) });
    metrics.httpDuration.observe(labels, reply.elapsedTime / 1000);
  });

  // Note for a real deployment: this shows internal numbers, so it belongs on an internal port or
  // behind the same access control as the rest of the API, not on the public internet.
  app.get("/metrics", async (_request, reply) => {
    metrics.beginScrape();
    const body = await metrics.registry.metrics();
    return reply.type(metrics.registry.contentType).send(body);
  });
}
