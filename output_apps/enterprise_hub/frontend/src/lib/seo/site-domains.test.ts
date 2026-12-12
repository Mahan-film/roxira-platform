import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { resolveSeoDomain, SITE_ORIGINS } from "./site-domains.ts";

test("resolveSeoDomain maps primary, www, port-suffixed, and fallback hosts", () => {
  assert.equal(resolveSeoDomain("roxira.ir"), "roxira.ir");
  assert.equal(resolveSeoDomain("www.roxira.ir:443"), "roxira.ir");
  assert.equal(resolveSeoDomain("roxira.net"), "roxira.net");
  assert.equal(resolveSeoDomain("WWW.ROXIRA.NET"), "roxira.net");
  assert.equal(resolveSeoDomain("ghazihoushmand.ir"), "ghazihoushmand.ir");
  assert.equal(resolveSeoDomain("www.ghazihoushmand.ir:3001"), "ghazihoushmand.ir");
  assert.equal(resolveSeoDomain("127.0.0.1:3001"), "roxira.ir");
  assert.equal(resolveSeoDomain(null), "roxira.ir");
});

test("SITE_ORIGINS uses https origins with no trailing slashes", () => {
  for (const [domain, origin] of Object.entries(SITE_ORIGINS)) {
    assert.equal(origin, `https://${domain}`);
    assert.equal(origin.endsWith("/"), false);
  }
});

test("robots.ts disallows /app and /admin and allows legal crawlers", () => {
  const robotsPath = path.resolve(process.cwd(), "src/app/robots.ts");
  const src = readFileSync(robotsPath, "utf8");
  assert.match(src, /"\/app"/);
  assert.match(src, /"\/app\/"/);
  assert.match(src, /"\/admin"/);
  assert.match(src, /"\/admin\/"/);
  assert.match(src, /Googlebot/);
});
