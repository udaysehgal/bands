const { chromium } = require("playwright-core");
const path = require("path"), os = require("os"), fs = require("fs");
(async () => {
  const base = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const dir = fs.readdirSync(base).find((d) => d.startsWith("chromium-"));
  const exe = path.join(base, dir, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
  const fallback = path.join(base, dir, "chrome-mac/Chromium.app/Contents/MacOS/Chromium");
  const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : fallback });
  const [w, h, out] = [+process.argv[2] || 1280, +process.argv[3] || 900, process.argv[4] || "shot.png"];
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 2 });
  page.on("console", (m) => m.type() === "error" && console.log("console:", m.text().slice(0, 200)));
  await page.goto(process.env.URL || "http://localhost:3210", { waitUntil: "networkidle", timeout: 90000 });
  await page.waitForTimeout(6000);
  await page.screenshot({ path: out, fullPage: true });
  await browser.close();
})();
