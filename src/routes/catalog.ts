import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";

// JSON Schemas: Fastify checks every body against these before the handler runs
// (the same job as a Laravel Form Request's rules()).

const newLocation = {
  type: "object",
  required: ["code", "name", "kind"],
  additionalProperties: false,
  properties: {
    code: { type: "string", pattern: "^[A-Z0-9-]{2,20}$" },
    name: { type: "string", minLength: 1, maxLength: 100, pattern: "\\S" }, // at least one non-space
    kind: { enum: ["WAREHOUSE", "STORE"] },
  },
} as const;

const newProduct = {
  type: "object",
  required: ["sku", "name"],
  additionalProperties: false,
  properties: {
    sku: { type: "string", pattern: "^[A-Z0-9-]{3,30}$" },
    name: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" },
  },
} as const;

interface NewLocation {
  code: string;
  name: string;
  kind: "WAREHOUSE" | "STORE";
}

interface NewProduct {
  sku: string;
  name: string;
}

export function catalogRoutes(app: FastifyInstance, { pool }: Deps): void {
  app.post<{ Body: NewLocation }>("/locations", { schema: { body: newLocation } }, async (request, reply) => {
    const { code, name, kind } = request.body;
    const { rows } = await pool.query(
      "INSERT INTO locations (code, name, kind) VALUES ($1, $2, $3) RETURNING id, code, name, kind",
      [code, name, kind],
    );
    return reply.status(201).send(rows[0]);
  });

  app.get("/locations", async () => {
    const { rows } = await pool.query("SELECT id, code, name, kind FROM locations ORDER BY id");
    return rows;
  });

  app.post<{ Body: NewProduct }>("/products", { schema: { body: newProduct } }, async (request, reply) => {
    const { sku, name } = request.body;
    const { rows } = await pool.query("INSERT INTO products (sku, name) VALUES ($1, $2) RETURNING id, sku, name", [sku, name]);
    return reply.status(201).send(rows[0]);
  });
}
