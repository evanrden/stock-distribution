import type { FastifyInstance } from "fastify";
import type { RouteDeps } from "../app.js";
import { inSnapshot, inTransaction } from "../db/transaction.js";
import { notFound } from "../errors.js";
import { idSchema, parseId } from "../ids.js";
import { cancelShipment, type Count, createShipment, dispatchShipment, loadShipment, receiveShipment } from "../shipments/shipments.js";

const newShipment = {
  type: "object",
  required: ["warehouseId", "storeId"],
  additionalProperties: false,
  properties: {
    warehouseId: idSchema,
    storeId: idSchema,
  },
} as const;

const storeCount = {
  type: "object",
  required: ["lines"],
  additionalProperties: false,
  properties: {
    lines: {
      type: "array",
      minItems: 1,
      maxItems: 500,
      items: {
        type: "object",
        required: ["batchId", "received"],
        additionalProperties: false,
        properties: {
          batchId: idSchema,
          received: { type: "integer", minimum: 0, maximum: 1_000_000 },
        },
      },
    },
  },
} as const;

export function shipmentRoutes(app: FastifyInstance, { pool, today, minShelfLifeDays, metrics }: RouteDeps): void {
  const view = async (id: number) => {
    const shipment = await inSnapshot(pool, (db) => loadShipment(db, id));
    if (!shipment) throw notFound(`shipment ${id} does not exist`);
    return shipment;
  };

  app.post<{ Body: { warehouseId: number; storeId: number } }>("/shipments", { schema: { body: newShipment } }, async (request, reply) => {
    const { warehouseId, storeId } = request.body;
    const id = await inTransaction(pool, (db) => createShipment(db, warehouseId, storeId));
    return reply.status(201).send(await view(id));
  });

  app.get<{ Params: { id: string } }>("/shipments/:id", async (request) => view(parseId(request.params.id, "shipment")));

  app.post<{ Params: { id: string } }>("/shipments/:id/dispatch", async (request) => {
    const id = parseId(request.params.id, "shipment");
    const units = await inTransaction(pool, (db) => dispatchShipment(db, id, today(), minShelfLifeDays));
    metrics.unitsMoved.inc({ movement: "dispatched" }, units); // after the commit, never before
    return view(id);
  });

  app.post<{ Params: { id: string } }>("/shipments/:id/cancel", async (request) => {
    const id = parseId(request.params.id, "shipment");
    await inTransaction(pool, (db) => cancelShipment(db, id));
    return view(id);
  });

  app.post<{ Params: { id: string }; Body: { lines: Count[] } }>(
    "/shipments/:id/receive",
    { schema: { body: storeCount } },
    async (request) => {
      const id = parseId(request.params.id, "shipment");
      const { delivered, lost } = await inTransaction(pool, (db) => receiveShipment(db, id, request.body.lines));
      metrics.unitsMoved.inc({ movement: "delivered" }, delivered);
      metrics.unitsMoved.inc({ movement: "lost" }, lost);
      return view(id);
    },
  );
}
