"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { KeyRound } from "lucide-react";

import { useAccess } from "@/components/app/access-provider";
import { ErrorNotice, PageHeader, loadErrorMessage } from "@/components/app/app-ui";
import { EnterpriseRouteGuard } from "@/components/auth/enterprise-route-guard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { JalaliDateInput } from "@/components/ui/jalali-date-input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  API_SCOPES,
  createApiToken,
  listApiTokens,
  revokeApiToken,
  type ApiToken,
  type CreatedApiToken,
} from "@/lib/api/api-tokens-client";
import { buildTokenBody, scopeLabel, STATE_LABELS, toggleScope, tokenState, validateTokenForm } from "@/lib/api-tokens-ui";
import { formatJalaliDate, formatJalaliDateTime, formatNumber } from "@/lib/fa-format";

export default function ApiTokensPage() {
  const { can, loading: accessLoading } = useAccess();
  const isAdmin = can("security", "admin");

  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>([]);
  const [rateLimit, setRateLimit] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<CreatedApiToken | null>(null);
  const [revokingId, setRevokingId] = useState<number | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      setTokens(await listApiTokens(signal));
    } catch (err) {
      if (signal?.aborted) return;
      setError(loadErrorMessage(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (accessLoading) return;
    if (!isAdmin) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [accessLoading, isAdmin, load]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const input = { name, scopes, rateLimit, expiresOn };
    const problem = validateTokenForm(input);
    setFormError(problem);
    if (problem) return;
    setSaving(true);
    try {
      setCreated(await createApiToken(buildTokenBody(input)));
      setName("");
      setScopes([]);
      setRateLimit("");
      setExpiresOn("");
      await load();
    } catch (err) {
      setFormError(loadErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function revoke(id: number) {
    setRevokingId(id);
    setError(null);
    try {
      await revokeApiToken(id);
      await load();
    } catch (err) {
      setError(loadErrorMessage(err));
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <EnterpriseRouteGuard>
      <div className="flex flex-col gap-6" data-testid="api-tokens-page">
        <PageHeader
          title="توکن‌های API"
          description="توکن اتصال سامانه‌های بیرونی به API عمومی. هر توکن فقط دسترسی‌هایی دارد که اینجا می‌دهید و هر لحظه قابل ابطال است."
          icon={<KeyRound className="size-6" aria-hidden="true" />}
        />

        {accessLoading ? (
          <p className="text-sm text-muted-foreground" role="status">
            در حال بررسی دسترسی…
          </p>
        ) : !isAdmin ? (
          <ErrorNotice title="دسترسی کافی نیست" message="مدیریت توکن‌های API به دسترسی «مدیریت» در امنیت سازمان نیاز دارد." />
        ) : (
          <>
            {created && (
              <Card data-testid="token-created">
                <CardHeader>
                  <CardTitle>توکن ساخته شد</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-2 text-sm">
                  <p className="font-medium text-destructive">این توکن فقط همین یک بار نمایش داده می‌شود؛ همین حالا آن را در جای امن ذخیره کنید.</p>
                  <code className="break-all rounded-lg bg-muted p-2 text-xs" dir="ltr" data-testid="token-value">
                    {created.token}
                  </code>
                  <div>
                    <Button variant="outline" size="sm" onClick={() => setCreated(null)}>
                      ذخیره کردم، بستن
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader>
                <CardTitle>توکن تازه</CardTitle>
              </CardHeader>
              <CardContent>
                <form onSubmit={submit} className="flex flex-col gap-3" data-testid="token-form">
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="grid gap-1">
                      <Label htmlFor="token-name">نام</Label>
                      <Input id="token-name" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} data-testid="token-name" />
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor="token-rate">سقف درخواست در دقیقه (اختیاری)</Label>
                      <Input id="token-rate" inputMode="numeric" dir="ltr" value={rateLimit} onChange={(e) => setRateLimit(e.target.value)} />
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor="token-expiry">انقضا (اختیاری)</Label>
                      <JalaliDateInput id="token-expiry" value={expiresOn} onChange={setExpiresOn} />
                    </div>
                  </div>
                  <fieldset className="flex flex-wrap gap-x-4 gap-y-2">
                    <legend className="mb-1 text-sm font-medium">دسترسی‌ها</legend>
                    {API_SCOPES.map((scope) => (
                      <label key={scope} className="flex items-center gap-2 text-sm">
                        <input type="checkbox" checked={scopes.includes(scope)} onChange={() => setScopes((prev) => toggleScope(prev, scope))} data-testid={`token-scope-${scope}`} />
                        {scopeLabel(scope)}
                      </label>
                    ))}
                  </fieldset>
                  <div>
                    <Button type="submit" disabled={saving} data-testid="token-submit">
                      {saving ? "در حال ساخت..." : "ساخت توکن"}
                    </Button>
                  </div>
                  {formError && (
                    <p className="text-sm text-destructive" role="alert" data-testid="token-form-error">
                      {formError}
                    </p>
                  )}
                </form>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>توکن‌های سازمان</CardTitle>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <ErrorNotice title="خطا" message={error} />
                {loading ? (
                  <p className="text-sm text-muted-foreground" role="status" data-testid="tokens-loading">
                    در حال بارگذاری...
                  </p>
                ) : !error && tokens.length === 0 ? (
                  <p className="text-sm text-muted-foreground" data-testid="tokens-empty">
                    هنوز توکنی ساخته نشده است.
                  </p>
                ) : (
                  !error && (
                    <Table data-testid="tokens-table">
                      <TableHeader>
                        <TableRow>
                          <TableHead>نام</TableHead>
                          <TableHead>پیشوند</TableHead>
                          <TableHead>دسترسی‌ها</TableHead>
                          <TableHead>سقف/دقیقه</TableHead>
                          <TableHead>انقضا</TableHead>
                          <TableHead>آخرین استفاده</TableHead>
                          <TableHead>وضعیت</TableHead>
                          <TableHead />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {tokens.map((token) => {
                          const state = tokenState(token);
                          return (
                            <TableRow key={token.id} data-testid={`token-row-${token.id}`}>
                              <TableCell>{token.name}</TableCell>
                              <TableCell dir="ltr" className="text-start">
                                {token.tokenPrefix}…
                              </TableCell>
                              <TableCell>{token.scopes.map(scopeLabel).join("، ")}</TableCell>
                              <TableCell>{formatNumber(token.rateLimitPerMinute)}</TableCell>
                              <TableCell>{token.expiresAt ? formatJalaliDate(token.expiresAt) : "بدون انقضا"}</TableCell>
                              <TableCell>{token.lastUsedAt ? formatJalaliDateTime(token.lastUsedAt) : "-"}</TableCell>
                              <TableCell>
                                <Badge variant={state === "active" ? "default" : "secondary"}>{STATE_LABELS[state]}</Badge>
                              </TableCell>
                              <TableCell>
                                {state === "active" && (
                                  <Button size="sm" variant="destructive" disabled={revokingId === token.id} onClick={() => void revoke(token.id)} data-testid={`token-revoke-${token.id}`}>
                                    ابطال
                                  </Button>
                                )}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  )
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </EnterpriseRouteGuard>
  );
}
