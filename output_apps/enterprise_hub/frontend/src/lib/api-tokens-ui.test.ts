import { strict as assert } from "node:assert";
import { test } from "node:test";

import { buildTokenBody, scopeLabel, toggleScope, tokenState, validateTokenForm } from "./api-tokens-ui.ts";

const NOW = new Date("2026-12-02T10:00:00Z");
const form = { name: "اتصال فروشگاه", scopes: ["items:read"], rateLimit: "", expiresOn: "" };

test("tokenState distinguishes revoked, expired and active", () => {
  assert.equal(tokenState({ revokedAt: "2026-12-01T00:00:00Z", expiresAt: null }, NOW), "revoked");
  assert.equal(tokenState({ revokedAt: null, expiresAt: "2026-12-01T00:00:00Z" }, NOW), "expired");
  assert.equal(tokenState({ revokedAt: null, expiresAt: "2027-01-01T00:00:00Z" }, NOW), "active");
  assert.equal(tokenState({ revokedAt: null, expiresAt: null }, NOW), "active");
});

test("validateTokenForm checks name, scopes, rate limit and expiry", () => {
  assert.equal(validateTokenForm(form, NOW), null);
  assert.ok(validateTokenForm({ ...form, name: "  " }, NOW));
  assert.ok(validateTokenForm({ ...form, scopes: [] }, NOW));
  assert.ok(validateTokenForm({ ...form, rateLimit: "0" }, NOW));
  assert.ok(validateTokenForm({ ...form, rateLimit: "6001" }, NOW));
  assert.equal(validateTokenForm({ ...form, rateLimit: "60" }, NOW), null);
  assert.ok(validateTokenForm({ ...form, expiresOn: "2026-12-01" }, NOW));
  assert.equal(validateTokenForm({ ...form, expiresOn: "2027-01-01" }, NOW), null);
});

test("buildTokenBody omits empty optionals", () => {
  assert.deepEqual(buildTokenBody(form), { name: "اتصال فروشگاه", scopes: ["items:read"] });
  assert.deepEqual(buildTokenBody({ ...form, rateLimit: "120", expiresOn: "2027-01-01" }), {
    name: "اتصال فروشگاه",
    scopes: ["items:read"],
    rateLimitPerMinute: 120,
    expiresAt: "2027-01-01T23:59:59Z",
  });
});

test("toggleScope adds and removes; scope labels are Persian", () => {
  assert.deepEqual(toggleScope(["a"], "b"), ["a", "b"]);
  assert.deepEqual(toggleScope(["a", "b"], "a"), ["b"]);
  assert.equal(scopeLabel("items:read"), "خواندن کالاها");
  assert.equal(scopeLabel("x:y"), "x:y");
});
