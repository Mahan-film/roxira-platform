import { formatMoneyRial, type MoneyUnit } from "./fa-format.ts";

/**
 * Pure data definitions and helpers for /app/settings/ai-connections.
 * No React, no network, no secrets. Mirrors verified backend contracts:
 * - output_apps/enterprise_hub/mcp/mcp.controller.ts
 * - output_apps/enterprise_hub/mcp/mcp-http.handler.ts
 * - output_apps/enterprise_hub/mcp/mcp-tools.service.ts
 * - output_apps/enterprise_hub/modules/ai_policy/ai-data-policy.ts
 * - output_apps/enterprise_hub/modules/assistant/finance/copilot-proposal.adapter.ts
 * - output_apps/enterprise_hub/main.ts (Swagger/OpenAPI)
 */

export type AiUiLocale = "fa" | "en";
export type UiDirection = "rtl" | "ltr";

export function dirForLocale(locale: AiUiLocale): UiDirection {
  return locale === "en" ? "ltr" : "rtl";
}

export interface LocalizedText {
  fa: string;
  en: string;
}

export function pickText(text: LocalizedText, locale: AiUiLocale): string {
  return locale === "en" ? text.en : text.fa;
}

export interface ProtocolSpec {
  id: "mcp" | "openapi" | "signed-proposals";
  name: string;
  versionLabel: string;
  endpoint: string;
  transport: LocalizedText;
  auth: LocalizedText;
  guarantee: LocalizedText;
  liveStatusNote: LocalizedText;
}

export const SUPPORTED_PROTOCOLS: readonly ProtocolSpec[] = [
  {
    id: "mcp",
    name: "MCP 2025-06 JSON-RPC 2.0",
    versionLabel: "Streamable HTTP · stateless",
    endpoint: "POST /enterprise-hub/mcp",
    transport: {
      fa: "درخواست‌های بی‌حالت JSON-RPC 2.0 (متدهای GET و DELETE پاسخ ۴۰۵ می‌دهند).",
      en: "Stateless JSON-RPC 2.0 over HTTP (GET and DELETE return 405).",
    },
    auth: {
      fa: "JWT سازمانی (Bearer) + گارد دسترسی assistant:read؛ شناسه مستأجر فقط از JWT.",
      en: "Tenant JWT (Bearer) + assistant:read guard; tenant ID comes strictly from JWT.",
    },
    guarantee: {
      fa: "سرور roxira-enterprise-hub v1.0.0 — بدون نوشتن مستقیم روی پایگاه‌داده.",
      en: "Server roxira-enterprise-hub v1.0.0 — zero direct database writes.",
    },
    liveStatusNote: {
      fa: "پیاده‌سازی‌شده در بک‌اند (mcp.controller.ts)",
      en: "Implemented in backend (mcp.controller.ts)",
    },
  },
  {
    id: "openapi",
    name: "OpenAPI 3.1",
    versionLabel: "Swagger / REST",
    endpoint: "GET /docs (non-production)",
    transport: {
      fa: "قرارداد REST نسخه‌بندی‌شده برای ماژول‌های سازمانی با اعتبارسنجی دقیق DTO.",
      en: "Versioned REST contracts for enterprise modules with strict DTO validation.",
    },
    auth: {
      fa: "توکن API یا JWT سازمانی؛ نوشتن‌ها نیازمند کلید یکتایی (Idempotency-Key / X-Idempotency-Key).",
      en: "API token or tenant JWT; writes enforce idempotency keys (Idempotency-Key / X-Idempotency-Key).",
    },
    guarantee: {
      fa: "مستندات تعاملی فقط خارج از محیط تولید در مسیر /docs منتشر می‌شوند.",
      en: "Interactive schema docs are served at /docs outside production only.",
    },
    liveStatusNote: {
      fa: "تنظیم‌شده در main.ts",
      en: "Configured in main.ts",
    },
  },
  {
    id: "signed-proposals",
    name: "RFC 8785 JCS + HMAC-SHA256 Signed Proposals",
    versionLabel: "Human-in-the-loop",
    endpoint: "copilot-proposal.adapter.ts",
    transport: {
      fa: "پیشنهادهای مالی با مرتب‌سازی قطعی کلیدها (JCS) و امضای HMAC-SHA256 بازبینی می‌شوند.",
      en: "Financial proposals are canonicalized (JCS) and signed with HMAC-SHA256.",
    },
    auth: {
      fa: "اعتبارسنجی مجدد نقش، تطابق مستأجر، انقضای پیش‌فرض ۵ دقیقه و nonce یک‌بارمصرف.",
      en: "Re-checks RBAC, tenant match, default 5-minute TTL, and single-use nonce.",
    },
    guarantee: {
      fa: "عدم تطابق امضا/انقضا/مستأجر: ۴۰۳ · تکرار nonce: ۴۰۹ · مبالغ دقیق bigint.",
      en: "Signature/expiry/tenant mismatch: 403 · replayed nonce: 409 · exact bigint totals.",
    },
    liveStatusNote: {
      fa: "موتور امضا موجود در هسته؛ مسیر فهرست کارت‌های زنده هنوز منتشر نشده است.",
      en: "Signing adapter exists in core; live proposal list endpoint is not yet exposed.",
    },
  },
] as const;

export type McpToolKind = "read" | "propose";

export interface McpToolEntry {
  name: string;
  kind: McpToolKind;
  module: string;
  action: "read" | "create" | "controller_only";
  controllerScope: "assistant:read";
  actorType: "ai";
  idempotencyHeader: "Idempotency-Key / X-Idempotency-Key" | "N/A (read-only)";
  writesDirectly: false;
  maxRows: number | null;
  title: LocalizedText;
  description: LocalizedText;
}

/** Exact 12 tools registered in output_apps/enterprise_hub/mcp/mcp-http.handler.ts. */
export const MCP_TOOL_CATALOG: readonly McpToolEntry[] = [
  {
    name: "crm_list_leads",
    kind: "read",
    module: "crm",
    action: "read",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "N/A (read-only)",
    writesDirectly: false,
    maxRows: 100,
    title: { fa: "CRM: فهرست سرنخ‌ها", en: "CRM: List leads" },
    description: {
      fa: "فهرست صفحه‌بندی‌شده سرنخ‌های فروش با جست‌وجو و فیلتر مرحله.",
      en: "Paginated sales leads with search and pipeline stage filter.",
    },
  },
  {
    name: "crm_get_lead",
    kind: "read",
    module: "crm",
    action: "read",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "N/A (read-only)",
    writesDirectly: false,
    maxRows: 1,
    title: { fa: "CRM: دریافت سرنخ", en: "CRM: Get lead" },
    description: {
      fa: "دریافت جزئیات یک سرنخ بر اساس شناسه عددی.",
      en: "Fetch a single sales lead by positive integer ID.",
    },
  },
  {
    name: "hr_list_employees",
    kind: "read",
    module: "hr",
    action: "read",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "N/A (read-only)",
    writesDirectly: false,
    maxRows: 100,
    title: { fa: "HR: فهرست پرسنل", en: "HR: List employees" },
    description: {
      fa: "فهرست پرسنل با جست‌وجو (فقط دسترسی مدیریتی).",
      en: "Searchable employee directory (managerial permission required).",
    },
  },
  {
    name: "inventory_list_items",
    kind: "read",
    module: "inventory",
    action: "read",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "N/A (read-only)",
    writesDirectly: false,
    maxRows: 100,
    title: { fa: "انبار: فهرست کالاها", en: "Inventory: List items" },
    description: {
      fa: "فهرست کالاهای انبار همراه با شمارش هشدار کسری.",
      en: "Inventory catalog items with low-stock alert summary.",
    },
  },
  {
    name: "inventory_stock",
    kind: "read",
    module: "inventory",
    action: "read",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "N/A (read-only)",
    writesDirectly: false,
    maxRows: null,
    title: { fa: "انبار: موجودی یک انبار", en: "Inventory: Warehouse stock" },
    description: {
      fa: "استعلام موجودی یک انبار مشخص به تفکیک کالا.",
      en: "Stock balances for a single warehouse broken down by item.",
    },
  },
  {
    name: "accounting_trial_balance",
    kind: "read",
    module: "accounting",
    action: "read",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "N/A (read-only)",
    writesDirectly: false,
    maxRows: null,
    title: { fa: "حسابداری: تراز آزمایشی", en: "Accounting: Trial balance" },
    description: {
      fa: "تراز آزمایشی دفتر کل برای مستأجر احرازهویت‌شده.",
      en: "General ledger trial balance for the authenticated tenant.",
    },
  },
  {
    name: "accounting_account_ledger",
    kind: "read",
    module: "accounting",
    action: "read",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "N/A (read-only)",
    writesDirectly: false,
    maxRows: 100,
    title: { fa: "حسابداری: گردش حساب", en: "Accounting: Account ledger" },
    description: {
      fa: "گردش یک حساب دفتر کل همراه با مانده افتتاح و اختتام.",
      en: "Account ledger movements with opening and closing balances.",
    },
  },
  {
    name: "import_list_entities",
    kind: "read",
    module: "data_import",
    action: "controller_only",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "N/A (read-only)",
    writesDirectly: false,
    maxRows: null,
    title: { fa: "ورود داده: موجودیت‌ها", en: "Import: List entities" },
    description: {
      fa: "فهرست موجودیت‌های قابل ورود و فیلدهای هرکدام (فقط گارد assistant:read).",
      en: "Importable entity descriptors and fields (guarded by controller assistant:read).",
    },
  },
  {
    name: "import_list_batches",
    kind: "read",
    module: "data_import",
    action: "read",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "N/A (read-only)",
    writesDirectly: false,
    maxRows: null,
    title: { fa: "ورود داده: دسته‌ها", en: "Import: List batches" },
    description: {
      fa: "آخرین دسته‌های ورود داده مستأجر (دسترسی data_import:read).",
      en: "Recent tenant import batches (requires data_import:read).",
    },
  },
  {
    name: "crm_propose_lead",
    kind: "propose",
    module: "crm",
    action: "create",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "Idempotency-Key / X-Idempotency-Key",
    writesDirectly: false,
    maxRows: null,
    title: { fa: "CRM: پیشنهاد ثبت سرنخ", en: "CRM: Propose lead" },
    description: {
      fa: "اعتبارسنجی فیلدهای سرنخ و بازگرداندن پیشنهاد بدون نوشتن؛ ثبت پس از تأیید انسانی در UI.",
      en: "Validates lead fields and returns a proposal with no write; human confirmation posts via REST.",
    },
  },
  {
    name: "hr_propose_employee",
    kind: "propose",
    module: "hr",
    action: "create",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "Idempotency-Key / X-Idempotency-Key",
    writesDirectly: false,
    maxRows: null,
    title: { fa: "HR: پیشنهاد ثبت پرسنل", en: "HR: Propose employee" },
    description: {
      fa: "اعتبارسنجی فیلدهای پرسنل و تشخیص کد ملی تکراری بدون نوشتن مستقیم.",
      en: "Validates employee fields and flags duplicate national IDs without writing.",
    },
  },
  {
    name: "accounting_propose_journal",
    kind: "propose",
    module: "accounting",
    action: "create",
    controllerScope: "assistant:read",
    actorType: "ai",
    idempotencyHeader: "Idempotency-Key / X-Idempotency-Key",
    writesDirectly: false,
    maxRows: null,
    title: { fa: "حسابداری: پیشنهاد سند", en: "Accounting: Propose journal" },
    description: {
      fa: "اعتبارسنجی تراز بدهکار/بستانکار سطرهای سند دوطرفه بدون ثبت روی دفتر کل.",
      en: "Validates double-entry debit/credit balance without writing to the ledger.",
    },
  },
] as const;

export function formatToolScope(tool: McpToolEntry): string {
  if (tool.action === "controller_only") return tool.controllerScope;
  return `${tool.module}:${tool.action}`;
}

export function filterMcpTools(
  tools: readonly McpToolEntry[],
  query: string,
  kind: "all" | McpToolKind,
): McpToolEntry[] {
  const q = query.trim().toLowerCase();
  return tools.filter((tool) => {
    if (kind !== "all" && tool.kind !== kind) return false;
    if (!q) return true;
    const haystack = [
      tool.name,
      tool.module,
      formatToolScope(tool),
      tool.title.fa,
      tool.title.en,
      tool.description.fa,
      tool.description.en,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export type ServerDataPolicyMode = "test_accounts" | "production" | "eu_tenant";
export type ResolvedDataPolicyTier =
  | "private_zdr"
  | "standard_no_log"
  | "standard_test"
  | "server_enforced_unknown";

export interface DataPolicyDisplay {
  tier: ResolvedDataPolicyTier;
  badge: LocalizedText;
  summary: LocalizedText;
  isFailClosedUnknown: boolean;
}

/**
 * Resolves the Data Policy Mode badge strictly from explicit server policy input.
 * Fail closed: if no live mode endpoint is available, never claim Zero-Data-Retention is active.
 */
export function resolveDataPolicyMode(
  serverMode?: ServerDataPolicyMode | null,
): DataPolicyDisplay {
  if (serverMode === "eu_tenant") {
    return {
      tier: "private_zdr",
      badge: {
        fa: "حالت خصوصی با عدم نگهداری داده (EU / No-Log)",
        en: "Zero-Data-Retention Private Mode",
      },
      summary: {
        fa: "داده‌های تجاری و شخصی فقط به ارائه‌دهندگان مقیم اتحادیه اروپا با سیاست عدم آموزش و عدم نگهداری (eu_no_log) ارسال می‌شوند.",
        en: "Tenant-business and personal data are restricted to EU-resident, no-training providers (eu_no_log).",
      },
      isFailClosedUnknown: false,
    };
  }
  if (serverMode === "production") {
    return {
      tier: "standard_no_log",
      badge: {
        fa: "استاندارد (Production · No-Log)",
        en: "Standard (Production · No-Log)",
      },
      summary: {
        fa: "داده‌های تجاری و شخصی فقط از مسیر ارائه‌دهندگان بدون ثبت و بدون آموزش (no_log / eu_no_log) عبور می‌کنند.",
        en: "Tenant-business and personal data allow no_log and eu_no_log providers only.",
      },
      isFailClosedUnknown: false,
    };
  }
  if (serverMode === "test_accounts") {
    return {
      tier: "standard_test",
      badge: {
        fa: "استاندارد (حساب‌های آزمایشی)",
        en: "Standard (Test Accounts)",
      },
      summary: {
        fa: "مسیرهای رایگان/آزمایشی برای حساب‌های تستی مجازند؛ برای مشتریان واقعی حالت production یا eu_tenant فعال می‌شود.",
        en: "Free/test-tier routing is permitted for test accounts; production customers require production or eu_tenant.",
      },
      isFailClosedUnknown: false,
    };
  }
  return {
    tier: "server_enforced_unknown",
    badge: {
      fa: "استاندارد / اعمال‌شده در سرور (تأییدنشده در API)",
      en: "Standard / Server-Enforced (Unexposed)",
    },
    summary: {
      fa: "وضعیت زنده config/ai_data_policy.json هنوز از طریق API به مرورگر ارسال نمی‌شود. در صورت خطا یا نبود پیکربندی، سرور به‌صورت fail-closed روی قوانین سخت‌گیرانه production قرار می‌گیرد.",
      en: "Live config/ai_data_policy.json mode is not yet exposed via API. On missing/invalid config, the server fails closed to strict production rules.",
    },
    isFailClosedUnknown: true,
  };
}

export interface DataClassRuleRow {
  dataClass: "public" | "tenant-business" | "personal";
  label: LocalizedText;
  testAccounts: string;
  production: string;
  euTenant: string;
}

/** Exact matrix from config/ai_data_policy.json. */
export const AI_DATA_CLASS_MATRIX: readonly DataClassRuleRow[] = [
  {
    dataClass: "public",
    label: { fa: "عمومی (public)", en: "Public" },
    testAccounts: "may_log · no_log · eu_no_log",
    production: "may_log · no_log · eu_no_log",
    euTenant: "may_log · no_log · eu_no_log",
  },
  {
    dataClass: "tenant-business",
    label: { fa: "تجاری سازمان (tenant-business)", en: "Tenant business" },
    testAccounts: "may_log · no_log · eu_no_log",
    production: "no_log · eu_no_log",
    euTenant: "eu_no_log",
  },
  {
    dataClass: "personal",
    label: { fa: "شخصی (personal)", en: "Personal" },
    testAccounts: "may_log · no_log · eu_no_log",
    production: "no_log · eu_no_log",
    euTenant: "eu_no_log",
  },
] as const;

export interface SignedProposalPreviewLine {
  description: string;
  baseMinor: string;
  vatMinor: string;
  totalMinor: string;
}

export interface SignedProposalPreview {
  tenantId: string;
  module: string;
  tool: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  lines: SignedProposalPreviewLine[];
  totalBaseMinor: string;
  totalVatMinor: string;
  grandTotalMinor: string;
  signature: string;
  isIllustrative: true;
}

export type ProposalVerificationStatus =
  | "verified_shape"
  | "expired"
  | "tenant_mismatch"
  | "missing_signature"
  | "replayed_nonce"
  | "invalid_amount";

export interface ProposalVerificationResult {
  status: ProposalVerificationStatus;
  httpCode: 200 | 400 | 403 | 409;
  label: LocalizedText;
}

const EXACT_INTEGER_RE = /^-?\d+$/;

/**
 * Formats an exact minor-unit integer (bigint or decimal integer string) through formatMoneyRial.
 * Rejects floats and malformed strings instead of silently coercing them with Number().
 */
export function formatMinorBigInt(
  value: bigint | string | null | undefined,
  unit: MoneyUnit = "rial",
): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "bigint") {
    return formatMoneyRial(value.toString(10), unit);
  }
  const trimmed = value.trim();
  if (!EXACT_INTEGER_RE.test(trimmed)) return "—";
  return formatMoneyRial(trimmed, unit);
}

/** Canonical RFC 8785-style JSON serializer (sorted keys, exact bigint strings, no whitespace). */
export function buildCanonicalPreviewJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (typeof value === "bigint") {
    return value.toString(10);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => buildCanonicalPreviewJson(item === undefined ? null : item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${buildCanonicalPreviewJson(obj[k])}`).join(",")}}`;
  }
  return "null";
}

/**
 * Verifies proposal envelope invariants mirroring verifySignedCopilotProposal
 * (structural/client-side check only — cryptographic HMAC verification always happens on the server).
 */
export function verifyProposalEnvelopeStatus(
  proposal: Pick<
    SignedProposalPreview,
    "tenantId" | "nonce" | "expiresAt" | "signature" | "totalBaseMinor" | "totalVatMinor" | "grandTotalMinor"
  >,
  ctx: {
    expectedTenantId: string;
    seenNonces?: ReadonlySet<string>;
    nowMs?: number;
  },
): ProposalVerificationResult {
  const now = ctx.nowMs ?? Date.now();
  if (!ctx.expectedTenantId || proposal.tenantId !== ctx.expectedTenantId) {
    return {
      status: "tenant_mismatch",
      httpCode: 403,
      label: { fa: "عدم تطابق مستأجر (403)", en: "Tenant mismatch (403)" },
    };
  }
  if (
    !EXACT_INTEGER_RE.test(proposal.totalBaseMinor) ||
    !EXACT_INTEGER_RE.test(proposal.totalVatMinor) ||
    !EXACT_INTEGER_RE.test(proposal.grandTotalMinor) ||
    BigInt(proposal.totalBaseMinor) + BigInt(proposal.totalVatMinor) !== BigInt(proposal.grandTotalMinor)
  ) {
    return {
      status: "invalid_amount",
      httpCode: 400,
      label: { fa: "عدم تراز مبالغ دقیق bigint (400)", en: "Invalid bigint amount total (400)" },
    };
  }
  if (!proposal.signature || !/^[0-9a-fA-F]{16,}$/.test(proposal.signature.replace(/…$/, ""))) {
    return {
      status: "missing_signature",
      httpCode: 403,
      label: { fa: "امضای HMAC نامعتبر یا مفقود (403)", en: "Invalid or missing HMAC signature (403)" },
    };
  }
  if (proposal.expiresAt <= now) {
    return {
      status: "expired",
      httpCode: 403,
      label: { fa: "مهلت پیشنهاد منقضی شده (403)", en: "Proposal expired (403)" },
    };
  }
  if (ctx.seenNonces?.has(`${ctx.expectedTenantId}:${proposal.nonce}`)) {
    return {
      status: "replayed_nonce",
      httpCode: 409,
      label: { fa: "nonce تکراری (409 Conflict)", en: "Replayed nonce (409 Conflict)" },
    };
  }
  return {
    status: "verified_shape",
    httpCode: 200,
    label: { fa: "ساختار معتبر — آماده بررسی سرور", en: "Valid envelope — server HMAC required" },
  };
}

/** Clearly labeled illustrative protocol-shape preview (no live backend proposal feed exists yet). */
export const ILLUSTRATIVE_PROPOSAL_PREVIEW: SignedProposalPreview = {
  tenantId: "tenant-preview-only",
  module: "accounting",
  tool: "accounting_propose_journal",
  nonce: "00000000000000000000000000000000",
  issuedAt: 1797600000000,
  expiresAt: 1797600300000,
  lines: [
    {
      description: "Illustrative line item (no DB record)",
      baseMinor: "10000000",
      vatMinor: "1000000",
      totalMinor: "11000000",
    },
  ],
  totalBaseMinor: "10000000",
  totalVatMinor: "1000000",
  grandTotalMinor: "11000000",
  signature: "0000000000000000000000000000000000000000000000000000000000000000",
  isIllustrative: true,
};

export interface TokenSummaryCounts {
  total: number;
  active: number;
  revoked: number;
  expired: number;
}

export function summarizeApiTokens(
  tokens: ReadonlyArray<{ revokedAt: string | null; expiresAt: string | null }>,
  now: Date = new Date(),
): TokenSummaryCounts {
  let active = 0;
  let revoked = 0;
  let expired = 0;
  for (const t of tokens) {
    if (t.revokedAt) {
      revoked += 1;
    } else if (t.expiresAt && new Date(t.expiresAt).getTime() <= now.getTime()) {
      expired += 1;
    } else {
      active += 1;
    }
  }
  return { total: tokens.length, active, revoked, expired };
}

const AI_AUDIT_PATTERN = /(assistant|mcp|api[_.-]?token|ai[_.-]?policy|policy|copilot)/i;

export function filterAiAuditEvents<T extends { action: string; resourceType?: string | null }>(
  items: readonly T[],
): T[] {
  return items.filter(
    (entry) =>
      AI_AUDIT_PATTERN.test(entry.action) ||
      (entry.resourceType ? AI_AUDIT_PATTERN.test(entry.resourceType) : false),
  );
}
