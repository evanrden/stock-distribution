import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createPool } from "../src/db/pool.js";
import { testApp } from "./helpers.js";

describe("GET /health", () => {
  it("is 200 when the database answers", async () => {
    const t = await testApp();
    try {
      const res = await t.get("/health");
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: "ok" });
    } finally {
      await t.close();
    }
  });

  it("is 503 when it doesn't, so Docker won't send traffic to it", async () => {
    // Port 1: nothing listens there, so the connection is refused at once.
    const pool = createPool("postgres://postgres:postgres@127.0.0.1:1/none");
    const app = buildApp({ pool, today: () => "2027-01-15", minShelfLifeDays: 90 }, { logStream: { write: () => {} } });
    try {
      const res = await app.inject({ method: "GET", url: "/health" });
      expect(res.statusCode).toBe(503);
      expect(res.headers["content-type"]).toContain("application/problem+json");
    } finally {
      await app.close();
      await pool.end();
    }
  });
});
