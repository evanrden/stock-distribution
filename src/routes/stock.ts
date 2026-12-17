import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { notFound } from "../errors.js";
import { parseId } from "../ids.js";

interface Row {
  location_id: number;
  location_code: string;
  kind: string;
  batch_id: number;
  batch_code: string;
  expires_on: string;
  quantity: number;
}

/** GET /products/:id/stock: where every unit of one product is, per location and batch. */
export function stockRoutes(app: FastifyInstance, { pool }: Deps): void {
  app.get<{ Params: { id: string } }>("/products/:id/stock", async (request) => {
    const productId = parseId(request.params.id, "product");
    const product = await pool.query<{ id: number; sku: string; name: string }>(
      "SELECT id, sku, name FROM products WHERE id = $1",
      [productId],
    );
    if (product.rows.length === 0) throw notFound(`product ${productId} does not exist`);

    const { rows } = await pool.query<Row>(
      `SELECT l.id AS location_id, l.code AS location_code, l.kind,
              b.id AS batch_id, b.batch_code, b.expires_on, s.quantity
       FROM stock s
       JOIN batches b ON b.id = s.batch_id
       JOIN locations l ON l.id = s.location_id
       WHERE b.product_id = $1 AND s.quantity > 0
       ORDER BY l.id, b.expires_on, b.id`,
      [productId],
    );

    const locations = new Map<number, { locationId: number; code: string; kind: string; quantity: number; batches: unknown[] }>();
    for (const r of rows) {
      let place = locations.get(r.location_id);
      if (!place) {
        place = { locationId: r.location_id, code: r.location_code, kind: r.kind, quantity: 0, batches: [] };
        locations.set(r.location_id, place);
      }
      place.quantity += r.quantity;
      place.batches.push({ batchId: r.batch_id, batchCode: r.batch_code, expiresOn: r.expires_on, quantity: r.quantity });
    }
    const p = product.rows[0]!;
    return {
      productId: p.id,
      sku: p.sku,
      name: p.name,
      total: rows.reduce((sum, r) => sum + r.quantity, 0),
      locations: [...locations.values()],
    };
  });
}
