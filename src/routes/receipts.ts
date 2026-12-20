import type { FastifyInstance } from "fastify";
import { idSchema } from "../ids.js";
import type { RouteDeps } from "../app.js";
import { isIsoDate } from "../dates.js";
import { inTransaction } from "../db/transaction.js";
import { HttpError, notAllowed, notFound } from "../errors.js";

const newReceipt = {
  type: "object",
  required: ["warehouseId", "productId", "batchCode", "expiresOn", "quantity"],
  additionalProperties: false,
  properties: {
    warehouseId: idSchema,
    productId: idSchema,
    batchCode: { type: "string", minLength: 1, maxLength: 40, pattern: "\\S" },
    expiresOn: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    quantity: { type: "integer", minimum: 1, maximum: 1_000_000 },
  },
} as const;

interface NewReceipt {
  warehouseId: number;
  productId: number;
  batchCode: string;
  expiresOn: string;
  quantity: number;
}

/** POST /receipts: a delivery from a supplier arrives at the warehouse as a new batch. */
export function receiptRoutes(app: FastifyInstance, { pool, today, metrics }: RouteDeps): void {
  app.post<{ Body: NewReceipt }>("/receipts", { schema: { body: newReceipt } }, async (request, reply) => {
    const { warehouseId, productId, batchCode, expiresOn, quantity } = request.body;
    if (!isIsoDate(expiresOn)) {
      throw new HttpError(400, `expiresOn is not a real date: ${expiresOn}`);
    }
    if (expiresOn <= today()) {
      throw notAllowed(`batch ${batchCode} has already expired (${expiresOn})`);
    }

    const batch = await inTransaction(pool, async (db) => {
      const location = await db.query<{ kind: string }>("SELECT kind FROM locations WHERE id = $1", [warehouseId]);
      if (location.rows.length === 0) throw notFound(`location ${warehouseId} does not exist`);
      if (location.rows[0]?.kind !== "WAREHOUSE") throw notAllowed("deliveries from suppliers only go to a warehouse");

      const product = await db.query("SELECT 1 FROM products WHERE id = $1", [productId]);
      if (product.rows.length === 0) throw notFound(`product ${productId} does not exist`);

      // A second delivery with the same batch code for the same product breaks the UNIQUE rule
      // and becomes a 409; the transaction rolls back, so no stock is added either.
      const inserted = await db.query<{ id: number }>(
        `INSERT INTO batches (product_id, batch_code, expires_on, received_quantity)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [productId, batchCode, expiresOn, quantity],
      );
      const batchId = inserted.rows[0]!.id;
      await db.query("INSERT INTO stock (location_id, batch_id, quantity) VALUES ($1, $2, $3)", [warehouseId, batchId, quantity]);
      await db.query(
        "INSERT INTO movements (kind, batch_id, to_location_id, quantity) VALUES ('RECEIPT', $1, $2, $3)",
        [batchId, warehouseId, quantity],
      );
      return { batchId, warehouseId, productId, batchCode, expiresOn, quantity };
    });
    metrics.unitsMoved.inc({ movement: "received" }, quantity);
    return reply.status(201).send(batch);
  });
}
