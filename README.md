# stock-distribution

A backend API that moves stock from a central warehouse to stores, the way a cosmetics or
auto-parts distributor does. Written in Node.js + TypeScript (Fastify) on PostgreSQL with plain
SQL, and tested against a real PostgreSQL.

What it handles:

- **Expiry first (FEFO).** Stock is kept per batch, and the batch that expires soonest ships first.
  A batch with under 90 days of shelf life left is never sent to a store.
- **Fair split when stock is short.** If stores ask for more than the warehouse has, each store
  gets a share in proportion to what it asked for, in whole units, without losing or inventing one.
- **Shipments.** Picked, in transit, received. The store counts what arrived, and anything short is
  recorded as lost.
- **Every unit accounted for.** For each batch: received from the supplier = on shelves + on the
  road + lost. An audit endpoint checks this, and every test that writes data checks it too.
- **Many users at once.** Row locks so two people can't hand out or ship the same units, a fixed
  locking order so they can't deadlock, and idempotency keys so a phone that retries doesn't
  create a duplicate.

## Endpoints

| Method and path | What it does |
|---|---|
| `POST /locations` | Add the warehouse or a store |
| `POST /products` | Add a product (SKU and name) |
| `POST /receipts` | A supplier delivery arrives at the warehouse as a batch (code, expiry date, quantity) |
| `GET /products/:id/stock` | Where every unit is: per location and batch, plus reserved, in transit and lost |
| `POST /requests` | A store asks for stock (optional `Idempotency-Key` header) |
| `GET /requests/:id` | The request, with what was allocated and which batches are reserved for it |
| `POST /allocations` | Share one product's free stock between every waiting request |
| `POST /shipments` | Pick everything reserved for one store into a shipment |
| `POST /shipments/:id/dispatch` | The shipment leaves the warehouse |
| `POST /shipments/:id/receive` | The store reports how many of each batch arrived |
| `POST /shipments/:id/cancel` | Cancel a picked shipment and release its stock |
| `GET /shipments/:id` | A shipment and its lines |
| `GET /audit/stock` | Does every unit still add up? |
| `GET /metrics` | Numbers for Prometheus (see Monitoring below) |
| `GET /health` | 200 when the database answers, 503 when it doesn't (used by Docker's health check) |

Errors use one JSON shape (`{"status", "title", "detail"}`, `application/problem+json`):

| Status | When |
|---|---|
| 400 | Bad input: wrong types (`"50"` is not 50), unknown fields, dates that don't exist, a store count that misses or repeats a batch |
| 404 | Unknown id, or a URL that doesn't exist |
| 409 | Already exists (same batch code twice), or a step out of order (dispatching twice, receiving before dispatch) |
| 422 | Not allowed: an expired batch, a delivery to a store, counting more than was sent, short-dated stock at dispatch, an idempotency key reused for a different request |
| 503 | A row stayed locked for over 5 seconds. Nothing was saved, `"retryable": true` |

## Example

Real responses from the API. The warehouse has two batches of a lipstick, L2406 (40 units,
expires 30 June 2027) and L2412 (60 units, 31 December 2027). Three stores ask for 60, 50 and 40,
so 150 for 100 units.

`POST /allocations` with `{"warehouseId": 1, "productId": 1}`:

```json
{
  "warehouseId": 1,
  "productId": 1,
  "available": 100,
  "requested": 150,
  "lines": [
    { "requestId": 1, "lineId": 1, "storeCode": "PIK", "requested": 60, "allocated": 40 },
    { "requestId": 2, "lineId": 2, "storeCode": "BSD", "requested": 50, "allocated": 33 },
    { "requestId": 3, "lineId": 3, "storeCode": "KG", "requested": 40, "allocated": 27 }
  ]
}
```

The exact shares are 40, 33.33 and 26.67. Everyone gets the rounded-down share (99 units), and the
one unit left goes to the store that lost the most to rounding (KG). PIK asked first, so it gets
the batch that expires first: all 40 of L2406.

PIK's shipment is dispatched, and the store counts 38 of the 40 on arrival.
`POST /shipments/1/receive` with `{"lines": [{"batchId": 1, "received": 38}]}`:

```json
{
  "id": 1,
  "status": "RECEIVED",
  "from": { "locationId": 1, "code": "DC-CIKARANG" },
  "to": { "locationId": 2, "code": "PIK" },
  "lines": [
    { "batchId": 1, "sku": "LIP-MATTE-01", "batchCode": "L2406", "expiresOn": "2027-06-30",
      "quantity": 40, "received": 38, "missing": 2 }
  ]
}
```

`GET /products/1/stock` afterwards (timestamps left out above):

```json
{
  "sku": "LIP-MATTE-01",
  "total": 98,
  "reserved": 60,
  "inTransit": 0,
  "lost": 2,
  "locations": [
    { "code": "DC-CIKARANG", "kind": "WAREHOUSE", "quantity": 60, "reserved": 60,
      "batches": [{ "batchCode": "L2412", "expiresOn": "2027-12-31", "quantity": 60, "reserved": 60 }] },
    { "code": "PIK", "kind": "STORE", "quantity": 38, "reserved": 0,
      "batches": [{ "batchCode": "L2406", "expiresOn": "2027-06-30", "quantity": 38, "reserved": 0 }] }
  ]
}
```

100 received = 60 in the warehouse + 38 at PIK + 2 lost, and `GET /audit/stock` answers
`{"ok": true, "mismatches": [], "problems": []}`.

## Decisions worth explaining

**Stock is stored per batch, not as one number per product.** Shipping by expiry date needs to
know which box is which. Every change is also written to a `movements` table that is never edited,
and the audit rebuilds each shelf from it.

**Reserve, then move.** Allocation only reserves units (`stock.reserved`). They stay on the warehouse
shelf until the shipment is dispatched. The database itself refuses `reserved > quantity` or
negative stock, as a second guard behind the code.

**Plain SQL instead of an ORM**, so the locking is visible: `SELECT ... FOR UPDATE` on the waiting
request lines, then on the shelves.

**Locks in a fixed order.** Allocation reserves shelves in expiry order and dispatch takes them in
batch id order. Two transactions taking the same two rows in opposite orders can each wait for the
other forever (a deadlock). Allocation now locks its shelves in batch id order first. A test builds
exactly that collision, and without the fixed order PostgreSQL cancels one side.

**My concurrency tests were passing with the locks deleted.** Sending 8 requests "at the same
moment" did not make them overlap: the first one could finish (in about 8 ms) before the others reached the
shared rows. The tests now hold a row lock, start the requests, wait until PostgreSQL shows them
all waiting, then let go. With that, removing any one lock makes a test fail.

**Idempotency keys per store.** A store app that loses its connection sends the request again with
the same `Idempotency-Key`. The second copy gets the first request back (200, header
`idempotent-replayed: true`). A unique index on (store, key) settles two copies sent at the same
moment; 8 copies at once create exactly one request.

**Shelf life is checked twice.** At allocation, and again at dispatch, because stock can fall under
the 90-day minimum while a picked shipment waits. Dispatch then answers 422 and the shipment can be
cancelled, which returns the units to free stock.

**Dates stay as `"2027-06-30"` text.** The `pg` driver turns a DATE into a JavaScript Date at local
midnight, which in UTC+7 prints as the day before. A test checks 1 January.

**Strict input.** Fastify by default turns `"50"` into 50 and drops unknown fields; both are off here.

### Bugs found by checking, and fixed

| What happened | Fix |
|---|---|
| Stock that became too short-dated while waiting was still dispatched | Dispatch re-checks shelf life; `POST /shipments/:id/cancel` releases the stock |
| An id above PostgreSQL's integer limit (e.g. `99999999999`) gave a 500 | Every id in a body has a maximum (400), and in a URL it is a 404 |
| A dropped idle database connection would have stopped the whole server | The pool's `error` event is logged instead |
| A retried request with the same key carried on after replying and tried to insert again (the client got the right answer, the log got an error) | A Fastify reply is "thenable", so `await`ing a function that returns it gives `undefined`. The replay now returns data and the handler sends it. Found by running the real server, not by the tests |
| Unknown URLs answered in a different error format | One `problem+json` 404 |
| Names made only of spaces were accepted | Must contain a non-space character |
| A second server starting while the first was migrating gave up after the 5 s lock limit and crashed | The limit is lifted only while waiting for the migration lock, and comes back for the migrations themselves (an `ALTER TABLE` stuck behind live traffic would block every request) |
| With all 10 database connections busy, a request (even `/health`) waited forever | Wait at most 5 s for a connection, then 503 "retry" |
| The stock view read shelves, then shipments: a dispatch in between showed 10 units as 20 (10 on shelves + 10 on the road) | Views that read several tables run in one read-only `REPEATABLE READ` snapshot (stock, request, shipment, audit) |
| A body over 1 MB was a 413 titled "Bad Request" | Correct titles for 413 and 415 |

Each fix has a test, and each was checked by removing the fix and watching its test fail. The
snapshot test makes the problem happen on purpose: it pauses the view between two queries and
commits a dispatch in the gap.

Checked and left as they are:

- A delivery that is already too short-dated to ship is still recorded. The boxes are physically
  in the warehouse, so the books must show them; the shelf-life rule keeps them from being sent.
- Allocating to 300 waiting stores at once takes about 0.3 s.
- There is no login or permissions: any caller can do anything. A real deployment needs
  authentication (e.g. stores only see and change their own requests) in front of this API.

## Run it

### With Docker

```bash
docker compose up --build      # API on http://localhost:3000, with its own PostgreSQL 18
node scripts/smoke.ts          # walks one warehouse-to-store journey against it
```

- The image is built in two stages: TypeScript is compiled in the first, and the second holds only
  the compiled JavaScript, production packages and the migrations (353 MB on `node:24-slim`).
- The app runs as the unprivileged `node` user, not root.
- `HEALTHCHECK` calls `/health`, and compose starts the API only once PostgreSQL reports healthy.
- `docker stop` sends SIGTERM: the server finishes the requests in flight, closes the database
  pool and exits with code 0.
- Data lives in the `pgdata` volume, so it survives `docker compose down` (but not `down -v`).

GitHub Actions checks all of this on every push: it builds the image, starts both containers, runs
the smoke test, checks the user id isn't 0, stops the API and checks the exit code, then removes
and recreates both containers and checks the data is still there.

### Monitoring: Prometheus and Grafana

```bash
docker compose --profile monitoring up --build
```

This also starts Prometheus (http://localhost:9090) and Grafana (http://localhost:3001), which
opens on a ready-made dashboard. The screenshot is from GitHub Actions: 40 runs of the smoke test,
each receiving 40 units and losing 1 on the way, so 1,600 received = 1,560 on shelves + 40 lost.

![Grafana dashboard](docs/dashboard.png)

What `GET /metrics` reports:

| Metric | What it is |
|---|---|
| `stock_units_moved_total{movement}` | Units received, dispatched, delivered and lost. Counted only after the database commit, so a rolled-back dispatch is never counted |
| `stock_units{state}` | Units on shelves, reserved and on the road, read from the database at each scrape |
| `stock_audit_ok` | 1 when every unit adds up (the same checks as `GET /audit/stock`), 0 when not, NaN when the database couldn't be read |
| `stock_db_up` | 1 when the database answered the scrape, 0 when not |
| `stock_http_requests_total`, `stock_http_request_duration_seconds` | Requests and response times per endpoint. Labelled by route template (`/shipments/:id/dispatch`), never the raw URL, or every id would become a new series |
| `stock_retryable_errors_total{reason}` | 503 "retry" answers: `lock_timeout`, `deadlock` or `pool_busy` |
| `stock_db_pool_connections{state}` | Open and idle connections, and requests waiting for one |

Alert rules (`monitoring/alerts.yml`): units don't add up, the database is down, the API is down,
many "retry" answers, over 5% of dispatched units lost in an hour. Each rule has a unit test
(`monitoring/alerts.test.yml`, run with `promtool test rules`) that feeds it made-up values and
checks it fires when it should and stays quiet when it shouldn't.

Two details worth knowing:

- The "lost" figure on the dashboard is the counter itself, not `increase()`. Prometheus
  estimates `increase()` from samples, and it first showed 41.4 lost lipsticks. Rates are fine
  as estimates; a stock count is not.
- `/metrics` shows internal numbers. In a real deployment it belongs on an internal network,
  not the public internet. Prometheus and Grafana only listen on `127.0.0.1`.

Bugs found by checking the monitoring, and fixed:

| What happened | Fix |
|---|---|
| The "over 5% lost" alert could never fire: it compared `lost` with `dispatched`, and PromQL only compares series whose labels match, so the result was always empty. Found by its unit test (10% lost, no alert) | `sum()` on both sides |
| With the database down, `/metrics` answered 500, so even the CPU and memory numbers vanished, and Prometheus would have reported the API itself as down | The database numbers are read separately; on failure `stock_db_up` is 0 and the scrape still succeeds. A `DatabaseDown` alert was added |
| `stock_audit_ok` would have read 0 while the database was down, firing "units don't add up" as a false alarm | It reads NaN (unknown), which never equals 0. The dashboard shows "Unknown: no database" |
| With all 10 connections busy, a scrape queued behind the requests and failed after the wait limit, just when the dashboard was needed | Metrics use a connection of their own, with short timeouts |
| Prometheus lost its history whenever its container was recreated | It keeps it in a volume; CI recreates it and checks the old samples are still there |

While fixing these I first cached the database reading for a second, so two quick scrapes could
show an old audit result. Its test caught it, and the reading is now taken fresh on every scrape.

GitHub Actions checks the setup on every push: `promtool` validates the config and alert rules,
the stack runs with two minutes of traffic, every dashboard query must return data, the alert rules
must be loaded with none firing, and the screenshot above is taken with Playwright.

### Without Docker

Needs Node.js 24. Nothing else: the tests and `npm run db` start their own PostgreSQL 18 from the
`embedded-postgres` package.

```bash
npm install
npm test            # 110 tests on a real PostgreSQL
npm run typecheck

npm run db          # a local PostgreSQL on port 5433 (data kept in .pg-local)
DATABASE_URL=postgres://postgres:postgres@localhost:5433/stock npm start   # API on port 3000

npm run build && npm run start:dist   # the compiled version, as in the container
```

Settings (environment variables): `DATABASE_URL`, `PORT` (3000), `MIN_SHELF_LIFE_DAYS` (90).
Migrations in `migrations/` run on startup, each once, in order (001 to 005).

## Layout

```
src/picking/fefo.ts            expiry-first picking (no database)
src/allocation/fairShares.ts   the proportional split (no database)
src/allocation/allocate.ts     allocation run: locks, reservations
src/shipments/shipments.ts     create, dispatch, receive, cancel
src/audit/reconcile.ts         the "every unit adds up" checks
src/routes/                    HTTP endpoints and their input rules
migrations/                    SQL schema, with CHECK constraints
test/                          110 tests, including parallel ones
scripts/smoke.ts               end-to-end check over real HTTP
src/metrics.ts                 Prometheus metrics
monitoring/                    Prometheus config, alert rules, Grafana dashboard
Dockerfile, docker-compose.yml the container setup
```

## License

MIT
