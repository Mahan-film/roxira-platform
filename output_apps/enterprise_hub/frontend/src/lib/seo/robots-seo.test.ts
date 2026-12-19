import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const FRONTEND_SRC = path.resolve(import.meta.dirname, "../..");

test("robots.ts disallows /app and /admin in TECHNICAL_DISALLOW for both LEGAL_CRAWLERS and *", () => {
  const robotsSource = fs.readFileSync(path.join(FRONTEND_SRC, "app/robots.ts"), "utf8");
  assert.match(robotsSource, /const TECHNICAL_DISALLOW\s*=\s*\[[^\]]*"\/app\/"/);
  assert.match(robotsSource, /const TECHNICAL_DISALLOW\s*=\s*\[[^\]]*"\/app"/);
  assert.match(robotsSource, /const TECHNICAL_DISALLOW\s*=\s*\[[^\]]*"\/admin\/"/);
  assert.match(robotsSource, /const TECHNICAL_DISALLOW\s*=\s*\[[^\]]*"\/admin"/);
  assert.match(robotsSource, /userAgent:\s*LEGAL_CRAWLERS[\s\S]*?disallow:\s*TECHNICAL_DISALLOW/);
  assert.match(robotsSource, /userAgent:\s*"\*"[\s\S]*?disallow:\s*\[\.\.\.TECHNICAL_DISALLOW/);
});

test("/en layout exports canonical, openGraph.images, and mutual hreflang pairs", () => {
  const enLayout = fs.readFileSync(path.join(FRONTEND_SRC, "app/en/layout.tsx"), "utf8");
  assert.match(enLayout, /canonical:\s*"https:\/\/roxira\.net"/);
  assert.match(enLayout, /en:\s*"https:\/\/roxira\.net\/en"/);
  assert.match(enLayout, /"fa-IR":\s*"https:\/\/roxira\.ir\/"/);
  assert.match(enLayout, /openGraph:/);
  assert.match(enLayout, /https:\/\/roxira\.net\/icons\/roxira-512\.png/);
});
