"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileCode2,
  KeyRound,
  Lock,
  PlugZap,
  RefreshCw,
  Search,
  ShieldCheck,
  TerminalSquare,
} from "lucide-react";

import { useAccess } from "@/components/app/access-provider";
import { ErrorNotice, PageHeader, loadErrorMessage } from "@/components/app/app-ui";
import { EnterpriseRouteGuard } from "@/components/auth/enterprise-route-guard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  fetchAiApiTokens,
  fetchAiAssistantStatus,
  fetchAiAuditEntries,
  fetchAiFinanceContext,
  fetchAiTenantContext,
} from "@/lib/api/ai-connections-client";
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
  pickText,
  resolveDataPolicyMode,
  summarizeApiTokens,
  verifyProposalEnvelopeStatus,
  type AiUiLocale,
  type McpToolKind,
  type TokenSummaryCounts,
} from "@/lib/ai-connections-ui";
import { formatJalaliDateTime, formatNumber } from "@/lib/fa-format";
import type { AuditEntry } from "@/types/access";
import type { FinanceContext } from "@/types/finance-assistant";
import type { TenantMe } from "@/types/tenants";

function localizeCount(value: number, locale: AiUiLocale): string {
  return locale === "en" ? String(value) : formatNumber(value);
}

export default function AiConnectionsPage() {
  const { can, loading: accessLoading } = useAccess();
  const canReadAssistant = can("assistant", "read");
  const canAdminSecurity = can("security", "admin");
  const canReadAudit = can("audit", "read");
  const canReadMembers = can("members", "read");
  const canOpenPage = canReadAssistant || canAdminSecurity || canReadMembers;

  const [locale, setLocale] = useState<AiUiLocale>("fa");
  const dir = dirForLocale(locale);
  const t = useCallback((fa: string, en: string) => (locale === "en" ? en : fa), [locale]);

  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [assistantEnabled, setAssistantEnabled] = useState<boolean | null>(null);
  const [financeContext, setFinanceContext] = useState<FinanceContext | null>(null);
  const [tenant, setTenant] = useState<TenantMe | null>(null);
  const [tokenSummary, setTokenSummary] = useState<TokenSummaryCounts | null>(null);
  const [auditEvents, setAuditEvents] = useState<AuditEntry[]>([]);

  const [toolQuery, setToolQuery] = useState("");
  const [toolKind, setToolKind] = useState<"all" | McpToolKind>("all");
  const [showCanonicalJson, setShowCanonicalJson] = useState(false);

  const loadData = useCallback(
    async (signal?: AbortSignal, isManualRefresh = false) => {
      if (isManualRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setStatusError(null);

      try {
        const errors: string[] = [];

        const tenantPromise = fetchAiTenantContext(signal)
          .then((res) => setTenant(res))
          .catch((err) => {
            if (!signal?.aborted) errors.push(loadErrorMessage(err));
          });

        const assistantPromise = canReadAssistant
          ? Promise.allSettled([
              fetchAiAssistantStatus(signal),
              fetchAiFinanceContext(signal),
            ]).then(([statusRes, ctxRes]) => {
              if (signal?.aborted) return;
              if (statusRes.status === "fulfilled") {
                setAssistantEnabled(statusRes.value.enabled);
              } else {
                setAssistantEnabled(null);
              }
              if (ctxRes.status === "fulfilled") {
                setFinanceContext(ctxRes.value);
              } else {
                setFinanceContext(null);
              }
            })
          : Promise.resolve().then(() => {
              setAssistantEnabled(null);
              setFinanceContext(null);
            });

        const tokensPromise = canAdminSecurity
          ? fetchAiApiTokens(signal)
              .then((tokens) => {
                if (!signal?.aborted) setTokenSummary(summarizeApiTokens(tokens));
              })
              .catch(() => {
                if (!signal?.aborted) setTokenSummary(null);
              })
          : Promise.resolve().then(() => setTokenSummary(null));

        const auditPromise = canReadAudit
          ? fetchAiAuditEntries(50, signal)
              .then((res) => {
                if (!signal?.aborted) setAuditEvents(filterAiAuditEvents(res.items));
              })
              .catch(() => {
                if (!signal?.aborted) setAuditEvents([]);
              })
          : Promise.resolve().then(() => setAuditEvents([]));

        await Promise.all([tenantPromise, assistantPromise, tokensPromise, auditPromise]);
        if (!signal?.aborted && errors.length > 0) {
          setStatusError(errors[0]);
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [canAdminSecurity, canReadAssistant, canReadAudit],
  );

  useEffect(() => {
    if (accessLoading) return;
    if (!canOpenPage) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    void loadData(controller.signal, false);
    return () => controller.abort();
  }, [accessLoading, canOpenPage, loadData]);

  // Fail closed: no browser-exposed policy mode endpoint exists yet, so never claim ZDR is active.
  const dataPolicy = useMemo(() => resolveDataPolicyMode(undefined), []);

  const filteredTools = useMemo(
    () => filterMcpTools(MCP_TOOL_CATALOG, toolQuery, toolKind),
    [toolQuery, toolKind],
  );

  const canonicalPreview = useMemo(() => {
    const { signature: _sig, isIllustrative: _ill, ...unsigned } = ILLUSTRATIVE_PROPOSAL_PREVIEW;
    return buildCanonicalPreviewJson(unsigned);
  }, []);

  const previewVerification = useMemo(
    () =>
      verifyProposalEnvelopeStatus(ILLUSTRATIVE_PROPOSAL_PREVIEW, {
        expectedTenantId: ILLUSTRATIVE_PROPOSAL_PREVIEW.tenantId,
        nowMs: ILLUSTRATIVE_PROPOSAL_PREVIEW.issuedAt + 1_000,
      }),
    [],
  );

  return (
    <EnterpriseRouteGuard>
      <div
        dir={dir}
        lang={locale}
        className="flex flex-col gap-6 text-start"
        data-testid="ai-connections-page"
      >
        <PageHeader
          title={t("اتصالات هوش مصنوعی و MCP", "AI & MCP Connections")}
          description={t(
            "مرکز کنترل خواندنی برای پروتکل‌های اتصال، سیاست نگهداری داده، کاتالوگ ابزارها و اعتبارسنجی کارت‌های امضاشده هوش مصنوعی.",
            "Read-only control center for integration protocols, data retention policy, MCP tool scopes, and signed proposal verification.",
          )}
          icon={<PlugZap className="size-6 shrink-0 text-primary" aria-hidden="true" />}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <div
                className="inline-flex rounded-lg border border-border bg-muted p-0.5"
                role="group"
                aria-label={t("انتخاب زبان صفحه", "Page language")}
              >
                <Button
                  type="button"
                  size="sm"
                  variant={locale === "fa" ? "secondary" : "ghost"}
                  className="h-7 px-2.5 text-xs"
                  aria-pressed={locale === "fa"}
                  onClick={() => setLocale("fa")}
                  data-testid="ai-lang-fa"
                >
                  فارسی
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={locale === "en" ? "secondary" : "ghost"}
                  className="h-7 px-2.5 text-xs"
                  aria-pressed={locale === "en"}
                  onClick={() => setLocale("en")}
                  data-testid="ai-lang-en"
                >
                  EN
                </Button>
              </div>
              {canOpenPage && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={refreshing || loading}
                  onClick={() => void loadData(undefined, true)}
                  data-testid="ai-connections-refresh"
                >
                  <RefreshCw
                    className={refreshing ? "size-3.5 animate-spin" : "size-3.5"}
                    aria-hidden="true"
                  />
                  <span>{refreshing ? t("در حال به‌روزرسانی…", "Refreshing…") : t("به‌روزرسانی وضعیت", "Refresh status")}</span>
                </Button>
              )}
            </div>
          }
        />

        {accessLoading ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4" role="status" aria-busy="true">
            <span className="sr-only">{t("در حال بررسی دسترسی…", "Checking permissions…")}</span>
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-24 w-full rounded-xl" />
            ))}
          </div>
        ) : !canOpenPage ? (
          <ErrorNotice
            title={t("دسترسی کافی نیست", "Access denied")}
            message={t(
              "مشاهده تنظیمات اتصال هوش مصنوعی و MCP نیازمند دسترسی assistant:read، members:read یا security:admin است.",
              "Viewing AI & MCP connection settings requires assistant:read, members:read, or security:admin permission.",
            )}
          />
        ) : (
          <>
            {statusError && (
              <ErrorNotice
                title={t("خطا در دریافت بخشی از وضعیت زنده", "Partial status load error")}
                message={statusError}
              />
            )}

            {/* 1. Compact live operational status strip */}
            <section
              aria-label={t("خلاصه وضعیت زنده", "Live operational status")}
              className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-2 lg:grid-cols-4"
              data-testid="ai-status-strip"
            >
              <div className="flex flex-col gap-1.5 bg-card p-4">
                <span className="text-xs text-muted-foreground">
                  {t("دستیار سازمانی (ASSISTANT_ENABLED)", "Business assistant")}
                </span>
                {loading ? (
                  <Skeleton className="h-5 w-24" />
                ) : !canReadAssistant ? (
                  <Badge variant="outline">{t("نیازمند assistant:read", "Needs assistant:read")}</Badge>
                ) : assistantEnabled === true ? (
                  <span className="inline-flex items-center gap-1.5 text-sm font-medium text-success">
                    <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                    {t("فعال", "Enabled")}
                  </span>
                ) : assistantEnabled === false ? (
                  <span className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
                    <Lock className="size-4 shrink-0" aria-hidden="true" />
                    {t("خاموش در سرور", "Disabled on server")}
                  </span>
                ) : (
                  <span className="text-sm text-muted-foreground">{t("نامشخص", "Unavailable")}</span>
                )}
                <span className="text-xs text-muted-foreground">
                  {t("مسیر: /enterprise-hub/assistant/status", "Source: /enterprise-hub/assistant/status")}
                </span>
              </div>

              <div className="flex flex-col gap-1.5 bg-card p-4">
                <span className="text-xs text-muted-foreground">
                  {t("زمینه مالی و ورودی صوتی", "Finance context & voice")}
                </span>
                {loading ? (
                  <Skeleton className="h-5 w-28" />
                ) : financeContext ? (
                  <span className="text-sm font-medium tabular-nums">
                    {financeContext.currency} · {financeContext.language.toUpperCase()} ({financeContext.direction.toUpperCase()})
                  </span>
                ) : (
                  <span className="text-sm text-muted-foreground">—</span>
                )}
                <span className="text-xs text-muted-foreground">
                  {financeContext
                    ? financeContext.voiceAvailable
                      ? t("رونویسی صوتی در دسترس", "Voice transcription available")
                      : t("رونویسی صوتی غیرفعال", "Voice transcription unavailable")
                    : t("مسیر: /assistant/finance/context", "Source: /assistant/finance/context")}
                </span>
              </div>

              <div className="flex flex-col gap-1.5 bg-card p-4">
                <span className="text-xs text-muted-foreground">
                  {t("توکن‌های فعال API", "Active API tokens")}
                </span>
                {loading ? (
                  <Skeleton className="h-5 w-20" />
                ) : !canAdminSecurity ? (
                  <Badge variant="outline">{t("نیازمند security:admin", "Needs security:admin")}</Badge>
                ) : tokenSummary ? (
                  <span className="text-sm font-medium tabular-nums">
                    {localizeCount(tokenSummary.active, locale)}{" "}
                    <span className="text-xs font-normal text-muted-foreground">
                      / {localizeCount(tokenSummary.total, locale)}
                    </span>
                  </span>
                ) : (
                  <span className="text-sm text-muted-foreground">—</span>
                )}
                <Link
                  href="/app/settings/api-tokens"
                  className="text-xs text-info underline-offset-4 hover:underline"
                >
                  {t("مدیریت توکن‌ها", "Manage tokens")}
                </Link>
              </div>

              <div className="flex flex-col gap-1.5 bg-card p-4">
                <span className="text-xs text-muted-foreground">
                  {t("حالت بدون رصد کارکنان", "No-employee-telemetry")}
                </span>
                {loading ? (
                  <Skeleton className="h-5 w-24" />
                ) : tenant ? (
                  <Badge variant={tenant.noEmployeeTelemetry ? "default" : "secondary"}>
                    {tenant.noEmployeeTelemetry
                      ? t("فعال", "Enabled")
                      : t("غیرفعال", "Disabled")}
                  </Badge>
                ) : (
                  <span className="text-sm text-muted-foreground">—</span>
                )}
                <Link
                  href="/app/settings"
                  className="text-xs text-info underline-offset-4 hover:underline"
                >
                  {t("تغییر در تنظیمات سازمان", "Configure in Settings")}
                </Link>
              </div>
            </section>

            {/* 2. Data Policy Mode & Governance Matrix */}
            <Card data-testid="ai-data-policy-card">
              <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex flex-col gap-1">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <ShieldCheck className="size-4 shrink-0 text-primary" aria-hidden="true" />
                    {t("سیاست نگهداری و مسیر داده هوش مصنوعی", "AI Data Policy Mode")}
                  </CardTitle>
                  <CardDescription className="max-w-[70ch] text-xs leading-relaxed">
                    {pickText(dataPolicy.summary, locale)}
                  </CardDescription>
                </div>
                <Badge
                  variant={dataPolicy.tier === "private_zdr" ? "default" : "outline"}
                  className={
                    dataPolicy.isFailClosedUnknown
                      ? "border-warning/40 bg-warning/10 text-warning"
                      : dataPolicy.tier === "private_zdr"
                        ? "bg-success text-background"
                        : ""
                  }
                  data-testid="ai-data-policy-badge"
                >
                  {dataPolicy.isFailClosedUnknown && (
                    <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
                  )}
                  {pickText(dataPolicy.badge, locale)}
                </Badge>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-start">{t("دسته داده", "Data class")}</TableHead>
                        <TableHead className="text-start">test_accounts</TableHead>
                        <TableHead className="text-start">production (Standard)</TableHead>
                        <TableHead className="text-start">eu_tenant (Private ZDR)</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {AI_DATA_CLASS_MATRIX.map((row) => (
                        <TableRow key={row.dataClass}>
                          <TableCell className="font-medium">{pickText(row.label, locale)}</TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground" dir="ltr">
                            {row.testAccounts}
                          </TableCell>
                          <TableCell className="font-mono text-xs" dir="ltr">
                            {row.production}
                          </TableCell>
                          <TableCell className="font-mono text-xs font-medium" dir="ltr">
                            {row.euTenant}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <p className="max-w-[75ch] text-xs text-muted-foreground">
                  {t(
                    "هیچ کلید، توکن یا رمز امضایی در کد مرورگر قرار نمی‌گیرد. همه درخواست‌های سمت کلاینت فقط از پروکسی هم‌مبدأ /api/backend عبور می‌کنند.",
                    "No model key, token, or HMAC signing secret ships to the browser. All client requests route exclusively through the same-origin /api/backend proxy.",
                  )}
                </p>
              </CardContent>
            </Card>

            {/* 3. Supported Protocols */}
            <section aria-labelledby="ai-protocols-heading" className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <h2 id="ai-protocols-heading" className="text-base font-semibold">
                  {t("پروتکل‌های پشتیبانی‌شده", "Supported Protocols")}
                </h2>
                <p className="text-xs text-muted-foreground">
                  {t(
                    "قراردادهای واقعی موجود در سرور NestJS بدون افشای اعتبارنامه‌ها.",
                    "Live protocol contracts mirrored from the NestJS backend with zero credentials exposed.",
                  )}
                </p>
              </div>
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
                {SUPPORTED_PROTOCOLS.map((protocol) => (
                  <div
                    key={protocol.id}
                    className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
                    data-testid={`ai-protocol-${protocol.id}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <h3 className="text-sm font-semibold leading-snug">{protocol.name}</h3>
                      <Badge variant="secondary" className="text-[11px]">
                        {protocol.versionLabel}
                      </Badge>
                    </div>
                    <code
                      className="block rounded-md bg-muted px-2.5 py-1.5 font-mono text-xs text-foreground"
                      dir="ltr"
                    >
                      {protocol.endpoint}
                    </code>
                    <div className="flex flex-col gap-1.5 text-xs text-muted-foreground leading-relaxed">
                      <p>{pickText(protocol.transport, locale)}</p>
                      <p>{pickText(protocol.auth, locale)}</p>
                      <p className="text-foreground/90">{pickText(protocol.guarantee, locale)}</p>
                    </div>
                    <div className="mt-auto pt-2">
                      <Separator className="mb-2" />
                      <p className="text-[11px] text-muted-foreground">
                        {pickText(protocol.liveStatusNote, locale)}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {/* 4. Read-Only MCP Tool Catalog & Scope Matrix */}
            <Card data-testid="ai-tool-catalog-card">
              <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                <div className="flex flex-col gap-1">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <TerminalSquare className="size-4 shrink-0 text-primary" aria-hidden="true" />
                    {t("کاتالوگ فقط‌خواندنی ابزارهای MCP و دسترسی‌ها", "Read-Only MCP Tool Catalog & Scopes")}
                  </CardTitle>
                  <CardDescription className="max-w-[70ch] text-xs">
                    {t(
                      "۱۲ ابزار واقعی ثبت‌شده در mcp-http.handler.ts. همه ابزارها با actorType='ai' بدون نوشتن مستقیم اجرا می‌شوند؛ ثبت تغییرات فقط پس از تأیید انسانی با Idempotency-Key / X-Idempotency-Key انجام می‌گیرد.",
                      "All 12 tools registered in mcp-http.handler.ts. Every tool executes with actorType='ai' and writesDirectly=false; mutations require human confirmation and Idempotency-Key / X-Idempotency-Key.",
                    )}
                  </CardDescription>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Label htmlFor="ai-tool-search" className="sr-only">
                      {t("جست‌وجوی ابزار MCP", "Search MCP tools")}
                    </Label>
                    <Search
                      className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <Input
                      id="ai-tool-search"
                      value={toolQuery}
                      onChange={(e) => setToolQuery(e.target.value)}
                      placeholder={t("جست‌وجوی نام یا ماژول…", "Filter by name or module…")}
                      className="h-8 w-52 ps-8 text-xs"
                      data-testid="ai-tool-search"
                    />
                  </div>
                  <div
                    className="inline-flex rounded-lg border border-border bg-muted p-0.5"
                    role="group"
                    aria-label={t("فیلتر نوع ابزار", "Filter tool kind")}
                  >
                    {(["all", "read", "propose"] as const).map((kind) => (
                      <Button
                        key={kind}
                        type="button"
                        size="sm"
                        variant={toolKind === kind ? "secondary" : "ghost"}
                        className="h-7 px-2.5 text-xs"
                        aria-pressed={toolKind === kind}
                        onClick={() => setToolKind(kind)}
                        data-testid={`ai-tool-filter-${kind}`}
                      >
                        {kind === "all"
                          ? t("همه", "All")
                          : kind === "read"
                            ? t("خواندنی (۹)", "Read (9)")
                            : t("پیشنهادی (۳)", "Propose (3)")}
                      </Button>
                    ))}
                  </div>
                </div>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                {filteredTools.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground" data-testid="ai-tools-empty">
                    {t(
                      "هیچ ابزاری با این فیلتر پیدا نشد. عبارت جست‌وجو را پاک کنید تا همه ۱۲ ابزار نمایش داده شوند.",
                      "No tools match this filter. Clear the search query to inspect all 12 registered tools.",
                    )}
                  </p>
                ) : (
                  <Table data-testid="ai-tools-table">
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-start">{t("نام ابزار", "Tool name")}</TableHead>
                        <TableHead className="text-start">{t("نوع", "Kind")}</TableHead>
                        <TableHead className="text-start">{t("دسترسی لازم", "Required scope")}</TableHead>
                        <TableHead className="text-start">{t("هویت و کلید یکتایی", "Actor & idempotency")}</TableHead>
                        <TableHead className="text-start">{t("توضیح", "Description")}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredTools.map((tool) => (
                        <TableRow key={tool.name}>
                          <TableCell>
                            <div className="flex flex-col gap-0.5">
                              <code className="font-mono text-xs font-medium" dir="ltr">
                                {tool.name}
                              </code>
                              <span className="text-[11px] text-muted-foreground">
                                {pickText(tool.title, locale)}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell>
                            <Badge variant={tool.kind === "propose" ? "default" : "secondary"}>
                              {tool.kind === "propose"
                                ? t("پیشنهاد (بدون نوشتن)", "Propose (no write)")
                                : t("فقط خواندنی", "Read-only")}
                            </Badge>
                          </TableCell>
                          <TableCell>
                            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]" dir="ltr">
                              {formatToolScope(tool)}
                            </code>
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-col gap-0.5 font-mono text-[11px] text-muted-foreground" dir="ltr">
                              <span>actorType: &apos;{tool.actorType}&apos;</span>
                              <span>{tool.idempotencyHeader}</span>
                            </div>
                          </TableCell>
                          <TableCell className="max-w-xs text-xs text-muted-foreground leading-relaxed">
                            {pickText(tool.description, locale)}
                            {tool.maxRows !== null && (
                              <span className="ms-1 tabular-nums text-[11px]">
                                ({t(`سقف ${formatNumber(tool.maxRows)} ردیف`, `max ${tool.maxRows} rows`)})
                              </span>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>

            {/* 5. Signed AI Action-Card Verification (subtle bg-ai-surface per DESIGN.md) */}
            <Card className="bg-ai-surface" data-testid="ai-signed-proposal-card">
              <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex flex-col gap-1">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <FileCode2 className="size-4 shrink-0 text-info" aria-hidden="true" />
                    {t(
                      "اعتبارسنجی کارت‌های پیشنهادی امضاشده (RFC 8785 JCS + HMAC-SHA256)",
                      "Signed AI Action-Card Verification (RFC 8785 JCS + HMAC-SHA256)",
                    )}
                  </CardTitle>
                  <CardDescription className="max-w-[72ch] text-xs leading-relaxed">
                    {t(
                      "فهرست زنده کارت‌های پیشنهادی هنوز روی REST منتشر نشده است. نمونه زیر فقط ساختار پروتکل و نمایش دقیق مبالغ bigint (بدون محاسبات اعشاری) را نشان می‌دهد.",
                      "A live signed-proposal list endpoint is not yet exposed. The preview below is an illustrative protocol envelope demonstrating exact bigint minor-unit formatting (zero float math).",
                    )}
                  </CardDescription>
                </div>
                <Badge variant="outline">
                  {t("نمونه ساختاری · بدون رکورد واقعی", "Illustrative shape · no DB record")}
                </Badge>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-lg border border-border bg-card p-3">
                    <span className="text-[11px] text-muted-foreground">
                      {t("ابزار مبدأ", "Source tool")}
                    </span>
                    <p className="mt-1 font-mono text-xs font-medium" dir="ltr">
                      {ILLUSTRATIVE_PROPOSAL_PREVIEW.tool}
                    </p>
                  </div>
                  <div className="rounded-lg border border-border bg-card p-3">
                    <span className="text-[11px] text-muted-foreground">
                      {t("مبلغ پایه (bigint)", "Base amount (bigint)")}
                    </span>
                    <p className="mt-1 text-sm font-medium tabular-nums">
                      {formatMinorBigInt(ILLUSTRATIVE_PROPOSAL_PREVIEW.totalBaseMinor, "rial")}
                    </p>
                  </div>
                  <div className="rounded-lg border border-border bg-card p-3">
                    <span className="text-[11px] text-muted-foreground">
                      {t("مالیات (bigint)", "Tax amount (bigint)")}
                    </span>
                    <p className="mt-1 text-sm font-medium tabular-nums">
                      {formatMinorBigInt(ILLUSTRATIVE_PROPOSAL_PREVIEW.totalVatMinor, "rial")}
                    </p>
                  </div>
                  <div className="rounded-lg border border-border bg-card p-3">
                    <span className="text-[11px] text-muted-foreground">
                      {t("جمع کل تأییدشده (bigint)", "Grand total (bigint)")}
                    </span>
                    <p className="mt-1 text-sm font-semibold tabular-nums">
                      {formatMinorBigInt(ILLUSTRATIVE_PROPOSAL_PREVIEW.grandTotalMinor, "rial")}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="secondary">
                      {pickText(previewVerification.label, locale)}
                    </Badge>
                    <span className="text-muted-foreground">
                      {t(
                        "قواعد رد سرور: عدم تطابق امضا/مستأجر/انقضا (403) · تکرار nonce (409) · مبالغ نامعتبر (400)",
                        "Server rejection rules: signature/tenant/expiry (403) · replayed nonce (409) · invalid amounts (400)",
                      )}
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-expanded={showCanonicalJson}
                    onClick={() => setShowCanonicalJson((prev) => !prev)}
                    data-testid="ai-toggle-canonical-json"
                  >
                    {showCanonicalJson ? (
                      <ChevronUp className="size-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="size-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {showCanonicalJson
                        ? t("بستن JSON استاندارد", "Hide canonical JSON")
                        : t("نمایش JSON استاندارد (JCS)", "Inspect canonical JSON (JCS)")}
                    </span>
                  </Button>
                </div>

                {showCanonicalJson && (
                  <pre
                    className="overflow-x-auto rounded-lg border border-border bg-card p-3 font-mono text-[11px] leading-relaxed text-foreground"
                    dir="ltr"
                    data-testid="ai-canonical-json-preview"
                  >
                    {canonicalPreview}
                  </pre>
                )}
              </CardContent>
            </Card>

            {/* 6. Recent AI / MCP / Policy / Token Audit Activity */}
            <Card data-testid="ai-audit-card">
              <CardHeader className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <KeyRound className="size-4 shrink-0 text-primary" aria-hidden="true" />
                    {t("رخدادهای اخیر هوش مصنوعی، سیاست‌ها و توکن‌ها", "Recent AI, Policy & Token Audit Events")}
                  </CardTitle>
                  <CardDescription className="text-xs">
                    {t(
                      "فیلترشده از زنجیره تغییرناپذیر /org/audit (فقط با دسترسی audit:read).",
                      "Filtered from the immutable /org/audit chain (requires audit:read).",
                    )}
                  </CardDescription>
                </div>
                <Link
                  href="/app/settings/audit"
                  className="text-xs text-info underline-offset-4 hover:underline"
                >
                  {t("مشاهده گزارش کامل", "Open full audit log")}
                </Link>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                {!canReadAudit ? (
                  <p className="text-xs text-muted-foreground">
                    {t(
                      "برای مشاهده رخدادهای امنیتی دسترسی audit:read لازم است.",
                      "Audit event inspection requires audit:read permission.",
                    )}
                  </p>
                ) : loading ? (
                  <Skeleton className="h-20 w-full rounded-lg" />
                ) : auditEvents.length === 0 ? (
                  <p className="py-4 text-xs text-muted-foreground" data-testid="ai-audit-empty">
                    {t(
                      "در ۵۰ رخداد اخیر سازمان، رویدادی مرتبط با assistant، mcp، policy یا api_token ثبت نشده است.",
                      "No assistant, mcp, policy, or api_token events appear in the 50 most recent audit entries.",
                    )}
                  </p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-start">{t("زمان", "Timestamp")}</TableHead>
                        <TableHead className="text-start">{t("عملیات", "Action")}</TableHead>
                        <TableHead className="text-start">{t("نوع منبع", "Resource")}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {auditEvents.slice(0, 10).map((entry) => (
                        <TableRow key={entry.id}>
                          <TableCell className="tabular-nums text-xs">
                            {formatJalaliDateTime(entry.createdAt)}
                          </TableCell>
                          <TableCell className="font-mono text-xs" dir="ltr">
                            {entry.action}
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground" dir="ltr">
                            {entry.resourceType ?? "—"}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>

            {/* 7. Related verified settings routes */}
            <nav
              aria-label={t("صفحات مرتبط", "Related pages")}
              className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border pt-4 text-xs"
            >
              <Link href="/app/settings/api-tokens" className="text-info underline-offset-4 hover:underline">
                {t("توکن‌های API", "API Tokens")}
              </Link>
              <Link href="/app/settings/policies" className="text-info underline-offset-4 hover:underline">
                {t("قواعد سازمان", "Tenant Policies")}
              </Link>
              <Link href="/app/settings/audit" className="text-info underline-offset-4 hover:underline">
                {t("گزارش رخدادها", "Audit Log")}
              </Link>
              <Link href="/app/accounting/assistant" className="text-info underline-offset-4 hover:underline">
                {t("دستیار مالی", "Finance Assistant")}
              </Link>
            </nav>
          </>
        )}
      </div>
    </EnterpriseRouteGuard>
  );
}
