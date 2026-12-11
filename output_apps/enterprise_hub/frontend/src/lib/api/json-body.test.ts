// Run: node --test src/lib/api/json-body.test.ts   (Node 22.18+ strips types natively)
import assert from "node:assert/strict";
import { test } from "node:test";

import { serializeJsonBody } from "./json-body.ts";

test("a plain object is JSON-encoded once", () => {
  assert.equal(serializeJsonBody({ a: 1 }), '{"a":1}');
});

test("an already-encoded string is sent unchanged, not double-encoded", () => {
  assert.equal(serializeJsonBody('{"a":1}'), '{"a":1}');
});

test("no body gives undefined", () => {
  assert.equal(serializeJsonBody(undefined), undefined);
  assert.equal(serializeJsonBody(null), undefined);
});
