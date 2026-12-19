import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  AI_DATA_CLASS_MATRIX,
  ILLUSTRATIVE_PROPOSAL_PREVIEW,
  MCP_TOOL_CATALOG,
  SUPPORTED_PROTOCOLS,
  buildCanonicalPreviewJson,
  dirForLocale,
  filterAiAuditEvents,
  filterMcpTools,
  formatMinorBigInt,
  formatToolScope,
  resolveDataPolicyMode,
  summarizeApiTokens,
  verifyProposalEnvelopeStatus,
} from "./ai-connections-ui.ts";

test("dirForLocale maps fa to rtl and en to ltr", () => {
  assert.equal(dirForLocale("fa"), "rtl");
  assert.equal(dirForLocale("en"), "ltr");
});

test("MCP_TOOL_CATALOG matches all 12 real server tools with writesDirectly=false and actorType=ai", () => {
  assert.equal(MCP_TOOL_CATALOG.length, 12);
  const reads = MCP_TOOL_CATALOG.filter((t) => t.kind === "read");
  const proposes = MCP_TOOL_CATALOG.filter((t) => t.kind === "propose");
  assert.equal(reads.length, 9);
  assert.equal(proposes.length, 3);
  for (const tool of MCP_TOOL_CATALOG) {
    assert.equal(tool.writesDirectly, false);
    assert.equal(tool.actorType, "ai");
    assert.equal(tool.controllerScope, "assistant:read");
  }
  const importEntities = MCP_TOOL_CATALOG.find((t) => t.name === "import_list_entities");
  assert.ok(importEntities);
  assert.equal(formatToolScope(importEntities), "assistant:read");
  const proposeJournal = MCP_TOOL_CATALOG.find((t) => t.name === "accounting_propose_journal");
  assert.ok(proposeJournal);
  assert.equal(formatToolScope(proposeJournal), "accounting:create");
  assert.match(proposeJournal.idempotencyHeader, /Idempotency-Key/);
});

test("SUPPORTED_PROTOCOLS covers MCP 2025-06, OpenAPI 3.1, and RFC 8785 JCS + HMAC-SHA256", () => {
  assert.equal(SUPPORTED_PROTOCOLS.length, 3);
  assert.ok(SUPPORTED_PROTOCOLS.some((p) => p.name.includes("MCP 2025-06 JSON-RPC 2.0")));
  assert.ok(SUPPORTED_PROTOCOLS.some((p) => p.name.includes("OpenAPI 3.1")));
  assert.ok(SUPPORTED_PROTOCOLS.some((p) => p.name.includes("RFC 8785 JCS + HMAC-SHA256")));
});

test("filterMcpTools filters by kind, module, English, and Persian text", () => {
  assert.equal(filterMcpTools(MCP_TOOL_CATALOG, "", "all").length, 12);
  assert.equal(filterMcpTools(MCP_TOOL_CATALOG, "", "propose").length, 3);
  assert.equal(filterMcpTools(MCP_TOOL_CATALOG, "inventory", "read").length, 2);
  assert.equal(filterMcpTools(MCP_TOOL_CATALOG, "تراز آزمایشی", "all")[0]?.name, "accounting_trial_balance");
  assert.equal(filterMcpTools(MCP_TOOL_CATALOG, "no-such-tool", "all").length, 0);
});

test("resolveDataPolicyMode fails closed when server mode is unexposed", () => {
  const unknown = resolveDataPolicyMode(undefined);
  assert.equal(unknown.tier, "server_enforced_unknown");
  assert.equal(unknown.isFailClosedUnknown, true);

  const eu = resolveDataPolicyMode("eu_tenant");
  assert.equal(eu.tier, "private_zdr");
  assert.equal(eu.isFailClosedUnknown, false);
  assert.match(eu.badge.en, /Zero-Data-Retention/);

  const prod = resolveDataPolicyMode("production");
  assert.equal(prod.tier, "standard_no_log");
  assert.equal(prod.isFailClosedUnknown, false);

  const testMode = resolveDataPolicyMode("test_accounts");
  assert.equal(testMode.tier, "standard_test");
  assert.equal(AI_DATA_CLASS_MATRIX.length, 3);
});

test("formatMinorBigInt preserves exact bigint precision and rejects floats", () => {
  assert.equal(formatMinorBigInt(null), "—");
  assert.equal(formatMinorBigInt(undefined), "—");
  assert.equal(formatMinorBigInt("12.34"), "—");
  assert.equal(formatMinorBigInt("not-a-number"), "—");

  const large = formatMinorBigInt(BigInt("900719925474099312"), "rial");
  assert.ok(large.includes("ریال"));
  assert.notEqual(large, formatMinorBigInt(BigInt("900719925474099313"), "rial"));

  const negative = formatMinorBigInt("-10000", "rial");
  assert.ok(negative.includes("ریال"));
});

test("buildCanonicalPreviewJson sorts keys deterministically and keeps exact bigint strings", () => {
  const a = buildCanonicalPreviewJson({ z: 1, a: { d: BigInt("900719925474099312"), b: "ok", u: undefined } });
  const b = buildCanonicalPreviewJson({ a: { b: "ok", d: BigInt("900719925474099312") }, z: 1 });
  assert.equal(a, b);
  assert.equal(a, '{"a":{"b":"ok","d":900719925474099312},"z":1}');
});

test("verifyProposalEnvelopeStatus enforces tenant match, bigint sum, signature, expiry, and nonce replay", () => {
  const nowMs = ILLUSTRATIVE_PROPOSAL_PREVIEW.issuedAt + 1_000;
  const ok = verifyProposalEnvelopeStatus(ILLUSTRATIVE_PROPOSAL_PREVIEW, {
    expectedTenantId: ILLUSTRATIVE_PROPOSAL_PREVIEW.tenantId,
    nowMs,
  });
  assert.equal(ok.status, "verified_shape");
  assert.equal(ok.httpCode, 200);

  const mismatch = verifyProposalEnvelopeStatus(ILLUSTRATIVE_PROPOSAL_PREVIEW, {
    expectedTenantId: "other-tenant",
    nowMs,
  });
  assert.equal(mismatch.status, "tenant_mismatch");
  assert.equal(mismatch.httpCode, 403);

  const badSum = verifyProposalEnvelopeStatus(
    { ...ILLUSTRATIVE_PROPOSAL_PREVIEW, grandTotalMinor: "999" },
    { expectedTenantId: ILLUSTRATIVE_PROPOSAL_PREVIEW.tenantId, nowMs },
  );
  assert.equal(badSum.status, "invalid_amount");
  assert.equal(badSum.httpCode, 400);

  const badSig = verifyProposalEnvelopeStatus(
    { ...ILLUSTRATIVE_PROPOSAL_PREVIEW, signature: "short" },
    { expectedTenantId: ILLUSTRATIVE_PROPOSAL_PREVIEW.tenantId, nowMs },
  );
  assert.equal(badSig.status, "missing_signature");
  assert.equal(badSig.httpCode, 403);

  const expired = verifyProposalEnvelopeStatus(ILLUSTRATIVE_PROPOSAL_PREVIEW, {
    expectedTenantId: ILLUSTRATIVE_PROPOSAL_PREVIEW.tenantId,
    nowMs: ILLUSTRATIVE_PROPOSAL_PREVIEW.expiresAt + 1,
  });
  assert.equal(expired.status, "expired");
  assert.equal(expired.httpCode, 403);

  const replayed = verifyProposalEnvelopeStatus(ILLUSTRATIVE_PROPOSAL_PREVIEW, {
    expectedTenantId: ILLUSTRATIVE_PROPOSAL_PREVIEW.tenantId,
    seenNonces: new Set([`${ILLUSTRATIVE_PROPOSAL_PREVIEW.tenantId}:${ILLUSTRATIVE_PROPOSAL_PREVIEW.nonce}`]),
    nowMs,
  });
  assert.equal(replayed.status, "replayed_nonce");
  assert.equal(replayed.httpCode, 409);
});

test("summarizeApiTokens counts active, revoked, and expired accurately", () => {
  const now = new Date("2026-12-19T10:00:00Z");
  const summary = summarizeApiTokens(
    [
      { revokedAt: null, expiresAt: null },
      { revokedAt: null, expiresAt: "2027-01-01T00:00:00Z" },
      { revokedAt: null, expiresAt: "2026-12-01T00:00:00Z" },
      { revokedAt: "2026-12-10T00:00:00Z", expiresAt: null },
    ],
    now,
  );
  assert.deepEqual(summary, { total: 4, active: 2, revoked: 1, expired: 1 });
});

test("filterAiAuditEvents keeps AI/MCP/policy/token entries only", () => {
  const filtered = filterAiAuditEvents([
    { action: "api_token.created", resourceType: "api_token" },
    { action: "mcp.tool.called", resourceType: "mcp" },
    { action: "invoice.posted", resourceType: "invoice" },
    { action: "policy.updated", resourceType: "tenant_policy" },
    { action: "assistant.chat", resourceType: null },
  ]);
  assert.equal(filtered.length, 4);
  assert.ok(!filtered.some((item) => item.action === "invoice.posted"));
});
