import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { allocateProduct } from "../allocation/allocate.js";
import type { Pool, PoolClient } from "../db/pool.js";
import { inTransaction } from "../db/transaction.js";
import { HttpError, notAllowed, notFound } from "../errors.js";
import { parseId } from "../ids.js";

const newRequest = {
  type: "object",
  required: ["storeId", "lines"],
  additionalProperties: false,
  properties: {
    storeId: { type: "integer", minimum: 1 },
    lines: {
      type: "array",
      minItems: 1,
      maxItems: 50,
      items: {
        type: "object",
        required: ["productId", "quantity"],
        additionalProperties: false,
        properties: {
          productId: { type: "integer", minimum: 1 },
          quantity: { type: "integer", minimum: 1, maximum: 100_000 },
        },
      },
    },
  },
} as const;

const newAllocation = {
  type: "object",
  required: ["warehouseId", "productId"],
  additionalProperties: false,
  properties: {
    warehouseId: { type: "integer", minimum: 1 },
    productId: { type: "integer", minimum: 1 },
  },
} as const;

interface NewRequest {
  storeId: number;
  lines: { productId: number; quantity: number }[];
}

export function requestRoutes(app: FastifyInstance, { pool, today, minShelfLifeDays }: Deps): void {
  /** POST /requests: a store asks the warehouse for stock. It waits until an allocation run. */
  app.post<{ Body: NewRequest }>("/requests", { schema: { body: newRequest } }, async (request, reply) => {
    const { storeId, lines } = request.body;
    const productIds = lines.map((l) => l.productId);
    if (new Set(productIds).size !== productIds.length) {
      throw new HttpError(400, "each product may appear only once in a request");
    }

    const view = await inTransaction(pool, async (db) => {
      const store = await db.query<{ kind: string }>("SELECT kind FROM locations WHERE id = $1", [storeId]);
      if (store.rows.length === 0) throw notFound(`location ${storeId} does not exist`);
      if (store.rows[0]?.kind !== "STORE") throw notAllowed("only a store can ask for stock");

      const found = await db.query<{ id: number }>("SELECT id FROM products WHERE id = ANY($1::int[])", [productIds]);
      const missing = productIds.filter((id) => !found.rows.some((r) => r.id === id));
      if (missing.length > 0) throw notFound(`product ${missing.join(", ")} does not exist`);

      const created = await db.query<{ id: number }>("INSERT INTO store_requests (store_id) VALUES ($1) RETURNING id", [storeId]);
      const requestId = created.rows[0]!.id;
      // One INSERT for all lines: unnest turns the two arrays back into rows.
      await db.query(
        `INSERT INTO request_lines (request_id, product_id, requested)
         SELECT $1, product_id, requested FROM unnest($2::int[], $3::int[]) AS l (product_id, requested)`,
        [requestId, productIds, lines.map((l) => l.quantity)],
      );
      return loadRequest(db, requestId);
    });
    return reply.status(201).send(view);
  });

  app.get<{ Params: { id: string } }>("/requests/:id", async (request) => {
    const view = await loadRequest(pool, parseId(request.params.id, "request"));
    if (!view) throw notFound(`request ${request.params.id} does not exist`);
    return view;
  });

  /** POST /allocations: share one product's warehouse stock between every waiting request. */
  app.post<{ Body: { warehouseId: number; productId: number } }>(
    "/allocations",
    { schema: { body: newAllocation } },
    async (request) => {
      const { warehouseId, productId } = request.body;
      return inTransaction(pool, (db) => allocateProduct(db, { warehouseId, productId, today: today(), minShelfLifeDays }));
    },
  );
}

type LineStatus = "WAITING" | "FULL" | "PARTIAL" | "NONE";

function lineStatus(requested: number, allocated: number | null): LineStatus {
  if (allocated === null) return "WAITING";
  if (allocated === requested) return "FULL";
  return allocated === 0 ? "NONE" : "PARTIAL";
}

/** A request with its lines and reserved batches, in three queries however many lines it has. */
async function loadRequest(db: Pool | PoolClient, requestId: number) {
  const head = await db.query<{ id: number; store_id: number; store_code: string; created_at: Date }>(
    `SELECT sr.id, sr.store_id, l.code AS store_code, sr.created_at
     FROM store_requests sr JOIN locations l ON l.id = sr.store_id
     WHERE sr.id = $1`,
    [requestId],
  );
  const request = head.rows[0];
  if (!request) return undefined;

  const lines = await db.query<{ id: number; product_id: number; sku: string; requested: number; allocated: number | null }>(
    `SELECT rl.id, rl.product_id, p.sku, rl.requested, rl.allocated
     FROM request_lines rl JOIN products p ON p.id = rl.product_id
     WHERE rl.request_id = $1
     ORDER BY rl.id`,
    [requestId],
  );
  const reserved = await db.query<{ request_line_id: number; batch_id: number; batch_code: string; expires_on: string; quantity: number }>(
    `SELECT r.request_line_id, r.batch_id, b.batch_code, b.expires_on, r.quantity
     FROM reservations r
     JOIN request_lines rl ON rl.id = r.request_line_id
     JOIN batches b ON b.id = r.batch_id
     WHERE rl.request_id = $1
     ORDER BY r.request_line_id, b.expires_on, r.batch_id`,
    [requestId],
  );

  return {
    id: request.id,
    storeId: request.store_id,
    storeCode: request.store_code,
    createdAt: request.created_at,
    lines: lines.rows.map((line) => ({
      lineId: line.id,
      productId: line.product_id,
      sku: line.sku,
      requested: line.requested,
      allocated: line.allocated,
      status: lineStatus(line.requested, line.allocated),
      reserved: reserved.rows
        .filter((r) => r.request_line_id === line.id)
        .map((r) => ({ batchId: r.batch_id, batchCode: r.batch_code, expiresOn: r.expires_on, quantity: r.quantity })),
    })),
  };
}
