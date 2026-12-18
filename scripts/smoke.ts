/**
 * Smoke test against a running server (Docker or `npm start`), over real HTTP:
 *   node scripts/smoke.ts http://localhost:3000
 *
 * Walks one warehouse-to-store journey and stops at the first unexpected answer. Codes get a
 * unique suffix, so it can run again against the same database.
 */
export {};

const base = process.argv[2] ?? "http://localhost:3000";
const run = Date.now().toString(36).toUpperCase();
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

async function call(expected: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status !== expected) {
    throw new Error(`${method} ${path}: expected ${expected}, got ${res.status}: ${text}`);
  }
  console.log(`ok  ${res.status} ${method} ${path}`);
  return text ? JSON.parse(text) : undefined;
}

function check(condition: boolean, what: string) {
  if (!condition) throw new Error(`check failed: ${what}`);
  console.log(`ok  ${what}`);
}

await call(200, "GET", "/health");
const warehouse = await call(201, "POST", "/locations", { code: `DC-${run}`, name: "Smoke DC", kind: "WAREHOUSE" });
const store = await call(201, "POST", "/locations", { code: `ST-${run}`, name: "Smoke store", kind: "STORE" });
const product = await call(201, "POST", "/products", { sku: `LIP-${run}`, name: "Smoke lipstick" });
const batch = await call(201, "POST", "/receipts", {
  warehouseId: warehouse.id,
  productId: product.id,
  batchCode: "SMOKE-1",
  expiresOn: inDays(365),
  quantity: 40,
});

const request = { storeId: store.id, lines: [{ productId: product.id, quantity: 30 }] };
const key = { "idempotency-key": `smoke-${run}` };
const first = await call(201, "POST", "/requests", request, key);
const again = await call(200, "POST", "/requests", request, key);
check(again.id === first.id, "a retry with the same Idempotency-Key returns the same request");

const allocation = await call(200, "POST", "/allocations", { warehouseId: warehouse.id, productId: product.id });
check(allocation.lines.length === 1 && allocation.lines[0].allocated === 30, "30 units allocated to the store");

const shipment = await call(201, "POST", "/shipments", { warehouseId: warehouse.id, storeId: store.id });
await call(200, "POST", `/shipments/${shipment.id}/dispatch`);
await call(409, "POST", `/shipments/${shipment.id}/dispatch`);
const received = await call(200, "POST", `/shipments/${shipment.id}/receive`, { lines: [{ batchId: batch.batchId, received: 29 }] });
check(received.lines[0].missing === 1, "1 unit recorded as lost");

const stock = await call(200, "GET", `/products/${product.id}/stock`);
check(stock.total === 39 && stock.lost === 1 && stock.inTransit === 0, "40 received = 10 in the warehouse + 29 at the store + 1 lost");

const audit = await call(200, "GET", "/audit/stock");
check(audit.ok === true, "the audit finds nothing wrong");
await call(404, "GET", "/no-such-page");

console.log("smoke test passed");
