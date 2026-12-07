// Launches headless Chromium on a local file:// page and prints its title.
// Run inside the browser layer: `node /opt/sb-browser/smoke.mjs`.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire("/usr/local/lib/node_modules/");
const { chromium } = require("playwright");

const dir = mkdtempSync(join(tmpdir(), "sb-smoke-"));
const page = join(dir, "index.html");
writeFileSync(page, "<!doctype html><title>sb browser smoke</title><p>ok</p>");
const browser = await chromium.launch({ headless: true });
try {
  const tab = await browser.newPage();
  await tab.goto(`file://${page}`);
  console.log(await tab.title());
} finally {
  await browser.close();
}
