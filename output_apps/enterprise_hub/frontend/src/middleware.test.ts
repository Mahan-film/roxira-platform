// Run: npx tsx --test src/middleware.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server.js";

import { middleware } from "./middleware.ts";

const call = (host: string, path: string, extraHeaders: Record<string, string> = {}) =>
  middleware(
    new NextRequest(`https://${host}${path}`, { headers: { host, ...extraHeaders } }),
  );
const location = (res: Response) => res.headers.get("location");

test("roxira.net: /app and /app/* are served directly by the unified dual-domain shell", () => {
  const rootApp = call("roxira.net", "/app");
  assert.equal(location(rootApp), null);
  assert.equal(rootApp.headers.get("x-middleware-next"), "1");

  const nestedApp = call("www.roxira.net", "/app/crm");
  assert.equal(location(nestedApp), null);
  assert.equal(nestedApp.headers.get("x-middleware-next"), "1");
});

test("roxira.net: /en/app/* 308-redirects to /app/*, and / still rewrites to /en", () => {
  const legacyRoot = call("roxira.net", "/en/app");
  assert.equal(legacyRoot.status, 308);
  assert.equal(location(legacyRoot), "https://roxira.net/app");

  const legacyNested = call("roxira.net", "/en/app/accounting?tab=1");
  assert.equal(legacyNested.status, 308);
  assert.equal(location(legacyNested), "https://roxira.net/app/accounting?tab=1");

  assert.equal(call("roxira.net", "/").headers.get("x-middleware-rewrite")?.endsWith("/en"), true);
});

test("roxira.net: other Iran-only suites still go to /, /admin stays a plain pass-through", () => {
  for (const path of ["/invoicing", "/accounting", "/hr", "/crm"]) {
    assert.equal(location(call("roxira.net", path)), "https://roxira.net/", path);
  }
  assert.equal(location(call("roxira.net", "/admin")), null);
});

test("roxira.net: /app/* preserves CSP headers and resolves host even with loopback x-forwarded-host", () => {
  const appRes = call("roxira.net", "/app/accounting", {
    "x-forwarded-host": "127.0.0.1:3001",
  });
  assert.equal(location(appRes), null);
  assert.equal(appRes.headers.get("x-middleware-next"), "1");
  assert.ok(
    appRes.headers.get("Content-Security-Policy-Report-Only") ||
      appRes.headers.get("Content-Security-Policy"),
  );

  const rootRewrite = call("roxira.net", "/", { "x-forwarded-host": "127.0.0.1:3001" });
  assert.equal(rootRewrite.headers.get("x-middleware-rewrite")?.endsWith("/en"), true);

  const viaForwardedHost = call("127.0.0.1:3001", "/", {
    "x-forwarded-host": "roxira.net, 10.0.0.1",
  });
  assert.equal(viaForwardedHost.headers.get("x-middleware-rewrite")?.endsWith("/en"), true);
});

test("roxira.ir keeps serving /app; the Smart Judge domain sends /app to roxira.ir", () => {
  assert.equal(location(call("roxira.ir", "/app")), null);
  assert.equal(location(call("ghazihoushmand.ir", "/app")), "https://roxira.ir/app");
});

test("roxira.ir redirects legacy pre-shell routes to /app/...", () => {
  assert.equal(location(call("roxira.ir", "/accounting")), "https://roxira.ir/app/accounting");
  assert.equal(location(call("roxira.ir", "/inventory")), "https://roxira.ir/app/inventory");
  assert.equal(location(call("roxira.ir", "/crm")), "https://roxira.ir/app/crm");
  assert.equal(location(call("roxira.ir", "/crm/import")), "https://roxira.ir/app/import");
  assert.equal(location(call("roxira.ir", "/hr")), "https://roxira.ir/app/hr");
  assert.equal(location(call("roxira.ir", "/invoicing")), "https://roxira.ir/app/invoicing");
  assert.equal(location(call("roxira.ir", "/invoicing/pos")), "https://roxira.ir/app/invoicing/pos");
});

