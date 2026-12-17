"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { CircleCheck, CircleX, ListChecks } from "lucide-react";

import { useAccess } from "@/components/app/access-provider";
import { ErrorNotice, PageHeader, loadErrorMessage } from "@/components/app/app-ui";
import { useAuth } from "@/components/auth/auth-provider";
import { EnterpriseRouteGuard } from "@/components/auth/enterprise-route-guard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  decideApprovalRequest,
  getApprovalRequest,
  listApprovalRequests,
  listApprovalRules,
  upsertApprovalRule,
  type ApprovalRequest,
  type ApprovalRequestStatus,
  type ApprovalRule,
} from "@/lib/api/approvals-client";
import {
  STATUS_FILTERS,
  buildRuleBody,
  canShowDecide,
  pendingCount,
  resourceTypeLabel,
  statusLabel,
  statusVariant,
  stepProgress,
  validateRuleForm,
} from "@/lib/approvals-ui";
import { formatJalaliDateTime, formatMoneyRial, formatNumber } from "@/lib/fa-format";
import { minorToRialString } from "@/lib/minor-money";

const EMPTY_RULE = { resourceType: "", stepOrder: "1", minAmountMinor: "", maxAmountMinor: "", approverRole: "" };

export default function ApprovalsPage() {
  const { can } = useAccess();
  const { user } = useAuth();
  const isAdmin = can("members", "admin");

  const [status, setStatus] = useState<ApprovalRequestStatus | "">("PENDING");
  const [requests, setRequests] = useState<ApprovalRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [rules, setRules] = useState<ApprovalRule[]>([]);
  const [rulesError, setRulesError] = useState<string | null>(null);

  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ApprovalRequest | null>(null);
  const [comment, setComment] = useState("");
  const [deciding, setDeciding] = useState(false);
  const [decideError, setDecideError] = useState<string | null>(null);

  const [ruleForm, setRuleForm] = useState(EMPTY_RULE);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [savingRule, setSavingRule] = useState(false);

  const loadRequests = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        setRequests(await listApprovalRequests(status || undefined, signal));
      } catch (err) {
        if (signal?.aborted) return;
        setError(loadErrorMessage(err));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [status],
  );

  const loadRules = useCallback(async (signal?: AbortSignal) => {
    setRulesError(null);
    try {
      setRules(await listApprovalRules(undefined, signal));
    } catch (err) {
      if (signal?.aborted) return;
      setRulesError(loadErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadRequests(controller.signal);
    return () => controller.abort();
  }, [loadRequests]);

  useEffect(() => {
    const controller = new AbortController();
    void loadRules(controller.signal);
    return () => controller.abort();
  }, [loadRules]);

  async function openRequest(id: string) {
    if (openId === id) {
      setOpenId(null);
      setDetail(null);
      return;
    }
    setOpenId(id);
    setDetail(null);
    setComment("");
    setDecideError(null);
    try {
      setDetail(await getApprovalRequest(id));
    } catch (err) {
      setDecideError(loadErrorMessage(err));
    }
  }

  async function decide(id: string, decision: "APPROVED" | "REJECTED") {
    setDeciding(true);
    setDecideError(null);
    try {
      const trimmed = comment.trim();
      await decideApprovalRequest(id, trimmed ? { decision, comment: trimmed } : { decision });
      setOpenId(null);
      setDetail(null);
      await loadRequests();
    } catch (err) {
      setDecideError(loadErrorMessage(err));
    } finally {
      setDeciding(false);
    }
  }

  async function submitRule(event: FormEvent) {
    event.preventDefault();
    const problem = validateRuleForm(ruleForm);
    setRuleError(problem);
    if (problem) return;
    setSavingRule(true);
    try {
      await upsertApprovalRule(buildRuleBody(ruleForm));
      setRuleForm(EMPTY_RULE);
      await loadRules();
    } catch (err) {
      setRuleError(loadErrorMessage(err));
    } finally {
      setSavingRule(false);
    }
  }

  const field = (key: keyof typeof EMPTY_RULE, value: string) => setRuleForm((prev) => ({ ...prev, [key]: value }));

  return (
    <EnterpriseRouteGuard>
      <div className="flex flex-col gap-6" data-testid="approvals-page">
        <PageHeader
          title="تأییدهای چندمرحله‌ای"
          description="درخواست‌های در انتظار تأیید، تصمیم هر مرحله و سقف‌های مبلغی تأییدکننده‌ها."
          icon={<ListChecks className="size-6" aria-hidden="true" />}
          actions={
            !loading && !error ? (
              <Badge variant="outline" data-testid="approvals-pending-count">
                در انتظار: {formatNumber(pendingCount(requests))}
              </Badge>
            ) : undefined
          }
        />

        <Card>
          <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <CardTitle>درخواست‌ها</CardTitle>
            <div className="grid gap-1">
              <Label htmlFor="approval-status" className="sr-only">
                وضعیت
              </Label>
              <select
                id="approval-status"
                className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm"
                value={status}
                onChange={(event) => setStatus(event.target.value as ApprovalRequestStatus | "")}
                data-testid="approvals-status-filter"
              >
                {STATUS_FILTERS.map((filter) => (
                  <option key={filter.value} value={filter.value}>
                    {filter.label}
                  </option>
                ))}
              </select>
            </div>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <ErrorNotice title="خطا در دریافت درخواست‌ها" message={error} />
            {loading ? (
              <p className="text-sm text-muted-foreground" role="status" data-testid="approvals-loading">
                در حال بارگذاری...
              </p>
            ) : !error && requests.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="approvals-empty">
                درخواستی با این وضعیت وجود ندارد.
              </p>
            ) : (
              !error && (
                <Table data-testid="approvals-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>موضوع</TableHead>
                      <TableHead>مبلغ</TableHead>
                      <TableHead>وضعیت</TableHead>
                      <TableHead>مرحله</TableHead>
                      <TableHead>تاریخ</TableHead>
                      <TableHead />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {requests.map((request) => (
                      <RequestRows
                        key={request.id}
                        request={request}
                        open={openId === request.id}
                        detail={openId === request.id ? detail : null}
                        canDecide={canShowDecide(request, user?.id)}
                        comment={comment}
                        onComment={setComment}
                        deciding={deciding}
                        decideError={openId === request.id ? decideError : null}
                        onToggle={() => void openRequest(request.id)}
                        onDecide={(decision) => void decide(request.id, decision)}
                      />
                    ))}
                  </TableBody>
                </Table>
              )
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>مراحل و سقف‌های تأیید</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4 overflow-x-auto">
            <ErrorNotice title="خطا در دریافت قواعد تأیید" message={rulesError} />
            {!rulesError && rules.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="approval-rules-empty">
                هنوز قاعدهٔ تأییدی تعریف نشده است.
              </p>
            ) : (
              !rulesError && (
                <Table data-testid="approval-rules-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>موضوع</TableHead>
                      <TableHead>مرحله</TableHead>
                      <TableHead>از مبلغ</TableHead>
                      <TableHead>تا مبلغ</TableHead>
                      <TableHead>تأییدکننده</TableHead>
                      <TableHead>وضعیت</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rules.map((rule) => (
                      <TableRow key={rule.id}>
                        <TableCell>{resourceTypeLabel(rule.resourceType)}</TableCell>
                        <TableCell>{formatNumber(rule.stepOrder)}</TableCell>
                        <TableCell>{formatMoneyRial(minorToRialString(rule.minAmountMinor))}</TableCell>
                        <TableCell>{rule.maxAmountMinor === null ? "بدون سقف" : formatMoneyRial(minorToRialString(rule.maxAmountMinor))}</TableCell>
                        <TableCell>{rule.approverRole}</TableCell>
                        <TableCell>
                          <Badge variant={rule.active ? "default" : "secondary"}>{rule.active ? "فعال" : "غیرفعال"}</Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )
            )}

            {isAdmin && (
              <form onSubmit={submitRule} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" data-testid="approval-rule-form">
                <div className="grid gap-1">
                  <Label htmlFor="rule-resource">نوع منبع</Label>
                  <Input id="rule-resource" value={ruleForm.resourceType} onChange={(e) => field("resourceType", e.target.value)} />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="rule-step">شمارهٔ مرحله</Label>
                  <Input id="rule-step" inputMode="numeric" value={ruleForm.stepOrder} onChange={(e) => field("stepOrder", e.target.value)} />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="rule-min">از مبلغ (ریال)</Label>
                  <Input id="rule-min" inputMode="decimal" value={ruleForm.minAmountMinor} onChange={(e) => field("minAmountMinor", e.target.value)} />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="rule-max">تا مبلغ (ریال، خالی = بدون سقف)</Label>
                  <Input id="rule-max" inputMode="decimal" value={ruleForm.maxAmountMinor} onChange={(e) => field("maxAmountMinor", e.target.value)} />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="rule-role">نقش تأییدکننده</Label>
                  <Input id="rule-role" value={ruleForm.approverRole} onChange={(e) => field("approverRole", e.target.value)} />
                </div>
                <div className="sm:col-span-2 lg:col-span-5">
                  <Button type="submit" disabled={savingRule} data-testid="approval-rule-submit">
                    {savingRule ? "در حال ثبت..." : "ثبت مرحله"}
                  </Button>
                  {ruleError && (
                    <p className="mt-2 text-sm text-destructive" role="alert">
                      {ruleError}
                    </p>
                  )}
                </div>
              </form>
            )}
          </CardContent>
        </Card>
      </div>
    </EnterpriseRouteGuard>
  );
}

interface RequestRowsProps {
  request: ApprovalRequest;
  open: boolean;
  detail: ApprovalRequest | null;
  canDecide: boolean;
  comment: string;
  onComment: (value: string) => void;
  deciding: boolean;
  decideError: string | null;
  onToggle: () => void;
  onDecide: (decision: "APPROVED" | "REJECTED") => void;
}

function RequestRows({ request, open, detail, canDecide, comment, onComment, deciding, decideError, onToggle, onDecide }: RequestRowsProps) {
  return (
    <>
      <TableRow data-testid={`approval-row-${request.id}`}>
        <TableCell>
          {resourceTypeLabel(request.resourceType)}
          <span className="block text-xs text-muted-foreground" dir="ltr">
            {request.resourceId}
          </span>
        </TableCell>
        <TableCell>{formatMoneyRial(minorToRialString(request.amountMinor))}</TableCell>
        <TableCell>
          <Badge variant={statusVariant(request.status)}>{statusLabel(request.status)}</Badge>
        </TableCell>
        <TableCell>{stepProgress(request)}</TableCell>
        <TableCell className="whitespace-nowrap">{formatJalaliDateTime(request.createdAt)}</TableCell>
        <TableCell>
          <Button size="sm" variant="outline" onClick={onToggle} data-testid={`approval-open-${request.id}`}>
            {open ? "بستن" : "جزئیات"}
          </Button>
        </TableCell>
      </TableRow>
      {open && (
        <TableRow data-testid={`approval-detail-${request.id}`}>
          <TableCell colSpan={6}>
            <div className="flex flex-col gap-3">
              {!detail && !decideError && <p className="text-sm text-muted-foreground">در حال بارگذاری جزئیات...</p>}
              {detail && (detail.decisions ?? []).length === 0 && (
                <p className="text-sm text-muted-foreground">هنوز تصمیمی ثبت نشده است.</p>
              )}
              {detail && (detail.decisions ?? []).length > 0 && (
                <ul className="flex flex-col gap-1 text-sm">
                  {(detail.decisions ?? []).map((decision) => (
                    <li key={decision.id}>
                      مرحلهٔ {formatNumber(decision.stepOrder)}:{" "}
                      {decision.decision === "APPROVED" ? "تأیید" : decision.decision === "REJECTED" ? "رد" : "ارجاع"} توسط{" "}
                      {decision.actorRole} — {formatJalaliDateTime(decision.decidedAt)}
                      {decision.comment ? ` — ${decision.comment}` : ""}
                    </li>
                  ))}
                </ul>
              )}
              {canDecide && (
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <div className="grid min-w-0 flex-1 gap-1">
                    <Label htmlFor={`approval-comment-${request.id}`}>توضیح (اختیاری)</Label>
                    <Input
                      id={`approval-comment-${request.id}`}
                      maxLength={1000}
                      value={comment}
                      onChange={(event) => onComment(event.target.value)}
                    />
                  </div>
                  <Button disabled={deciding} onClick={() => onDecide("APPROVED")} data-testid={`approval-approve-${request.id}`}>
                    <CircleCheck aria-hidden="true" />
                    تأیید
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={deciding}
                    onClick={() => onDecide("REJECTED")}
                    data-testid={`approval-reject-${request.id}`}
                  >
                    <CircleX aria-hidden="true" />
                    رد
                  </Button>
                </div>
              )}
              {decideError && (
                <p className="text-sm text-destructive" role="alert">
                  {decideError}
                </p>
              )}
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}
