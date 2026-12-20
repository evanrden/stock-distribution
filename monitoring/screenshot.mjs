// Takes a screenshot of the Grafana dashboard for the README. Run in CI after traffic, with
// Playwright installed for this step only: node monitoring/screenshot.mjs docs/dashboard.png
import { chromium } from "playwright";

const out = process.argv[2] ?? "dashboard.png";
const grafana = process.env.GRAFANA_URL ?? "http://localhost:3001";

const browser = await chromium.launch();
// Tall enough for the whole dashboard: Grafana only draws panels that are on screen.
const page = await browser.newPage({ viewport: { width: 1600, height: 1400 }, deviceScaleFactor: 1 });

// Report the chart queries, so an empty screenshot says why.
let queries = 0;
page.on("response", async (res) => {
  if (!res.url().includes("/api/ds/query")) return;
  queries += 1;
  if (res.status() >= 400) console.log(`query failed: ${res.status()} ${(await res.text()).slice(0, 300)}`);
});
page.on("console", (msg) => {
  if (msg.type() === "error") console.log(`browser error: ${msg.text().slice(0, 300)}`);
});

await page.goto(`${grafana}/d/stock-distribution/stock-distribution?orgId=1&from=now-10m&to=now&kiosk&theme=light`);

// Wait until the six time-series charts have drawn (uPlot canvases).
const drawn = await page
  .waitForFunction(() => document.querySelectorAll("canvas").length >= 6, null, { timeout: 60_000 })
  .then(() => true)
  .catch(() => false);
await page.waitForTimeout(3000);
console.log(`chart queries answered: ${queries}, canvases: ${await page.locator("canvas").count()}, drawn: ${drawn}`);

await page.screenshot({ path: out, fullPage: true });
await browser.close();
if (!drawn) {
  console.error("the charts did not draw; see the messages above");
  process.exit(1);
}
console.log(`saved ${out}`);
