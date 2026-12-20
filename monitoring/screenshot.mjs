// Takes a screenshot of the Grafana dashboard for the README. Run in CI after traffic, with
// Playwright installed for this step only: node monitoring/screenshot.mjs docs/dashboard.png
import { chromium } from "playwright";

const out = process.argv[2] ?? "dashboard.png";
const grafana = process.env.GRAFANA_URL ?? "http://localhost:3001";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
await page.goto(`${grafana}/d/stock-distribution/stock-distribution?orgId=1&from=now-10m&to=now&kiosk&theme=light`, {
  waitUntil: "networkidle",
});
await page.waitForTimeout(5000); // let every panel finish drawing
await page.screenshot({ path: out, fullPage: true });
await browser.close();
console.log(`saved ${out}`);
