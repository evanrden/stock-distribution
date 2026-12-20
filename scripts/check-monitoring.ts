/**
 * Checks the monitoring stack once it is running (used in CI after traffic has been sent):
 *   node scripts/check-monitoring.ts
 *
 * - Prometheus is scraping the API and has seen units move and be lost.
 * - Every query in the Grafana dashboard is valid and returns data (a typo in a panel would
 *   otherwise only show up as an empty chart).
 * - The alert rules are loaded, and none is firing.
 * - Grafana has the dashboard and its Prometheus data source works.
 */
import { readFileSync } from "node:fs";

const prometheus = process.env.PROMETHEUS_URL ?? "http://localhost:9090";
const grafana = process.env.GRAFANA_URL ?? "http://localhost:3001";

async function json(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status} ${await res.text()}`);
  return res.json();
}
async function query(expr: string): Promise<{ metric: Record<string, string>; value: [number, string] }[]> {
  const body = await json(`${prometheus}/api/v1/query?query=${encodeURIComponent(expr)}`);
  if (body.status !== "success") throw new Error(`query failed: ${expr}: ${JSON.stringify(body)}`);
  return body.data.result;
}
function ok(what: string) {
  console.log(`ok  ${what}`);
}

// 1. Prometheus sees the API and the traffic (wait up to 60 s for a few scrapes).
const deadline = Date.now() + 60_000;
for (;;) {
  const up = await query('up{job="stock-distribution"}');
  const lost = await query('stock_units_moved_total{movement="lost"}');
  if (up[0]?.value[1] === "1" && Number(lost[0]?.value[1] ?? 0) > 0) break;
  if (Date.now() > deadline) throw new Error(`Prometheus has not seen the traffic: up=${JSON.stringify(up)} lost=${JSON.stringify(lost)}`);
  await new Promise((r) => setTimeout(r, 2000));
}
ok("Prometheus scrapes the API and has seen units lost");

// 2. Every dashboard query returns data.
const dashboard = JSON.parse(readFileSync(new URL("../monitoring/grafana/dashboards/stock-distribution.json", import.meta.url), "utf8"));
for (const panel of dashboard.panels) {
  for (const target of panel.targets) {
    const result = await query(target.expr);
    if (result.length === 0) throw new Error(`panel "${panel.title}": no data for ${target.expr}`);
  }
  ok(`panel "${panel.title}" has data`);
}
const [audit] = await query("stock_audit_ok");
if (audit?.value[1] !== "1") throw new Error(`stock_audit_ok is ${audit?.value[1]}`);
ok("stock_audit_ok is 1");

// 3. Alert rules loaded, none firing.
const rules = await json(`${prometheus}/api/v1/rules`);
const names = rules.data.groups.flatMap((g: { rules: { name: string }[] }) => g.rules.map((r) => r.name));
for (const expected of ["StockDoesNotAddUp", "DatabaseDown", "ApiDown", "ManyRetryAnswers", "HighLossRate"]) {
  if (!names.includes(expected)) throw new Error(`alert rule ${expected} not loaded (have ${names.join(", ")})`);
}
const firing = (await json(`${prometheus}/api/v1/alerts`)).data.alerts.filter((a: { state: string }) => a.state === "firing");
if (firing.length > 0) throw new Error(`alerts firing: ${JSON.stringify(firing)}`);
ok(`${names.length} alert rules loaded, none firing`);

// 4. Grafana: dashboard provisioned, data source healthy.
const found = await json(`${grafana}/api/search?query=Stock%20distribution`);
if (!found.some((d: { uid: string }) => d.uid === "stock-distribution")) throw new Error(`dashboard not in Grafana: ${JSON.stringify(found)}`);
ok("Grafana has the dashboard");
const health = await json(`${grafana}/api/datasources/uid/prometheus/health`);
if (health.status !== "OK") throw new Error(`Grafana data source: ${JSON.stringify(health)}`);
ok("Grafana reaches Prometheus");

console.log("monitoring check passed");
