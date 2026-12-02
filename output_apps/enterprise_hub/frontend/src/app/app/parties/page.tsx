"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Download, Plus, Users } from "lucide-react";

import { useAccess } from "@/components/app/access-provider";
import { ErrorNotice, PageHeader, loadErrorMessage } from "@/components/app/app-ui";
import { EnterpriseRouteGuard } from "@/components/auth/enterprise-route-guard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  createParty,
  downloadPartiesXlsx,
  listParties,
  updateParty,
  type CustomerGroup,
  type Party,
  type PartyRole,
} from "@/lib/api/parties-client";
import { formatNumber } from "@/lib/fa-format";
import {
  EMPTY_PARTY_FORM,
  GROUP_LABELS,
  ROLE_FILTERS,
  ROLE_LABELS,
  buildCreateBody,
  buildUpdateBody,
  formFromParty,
  groupLabel,
  roleLabel,
  validatePartyForm,
  type PartyFormInput,
} from "@/lib/parties-ui";

const PAGE_SIZE = 50;
const SELECT_CLASS = "h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm";

export default function PartiesPage() {
  const { can } = useAccess();
  const canWrite = can("crm", "create");
  const canExport = can("accounting", "read") || can("crm", "read");

  const [parties, setParties] = useState<Party[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [role, setRole] = useState<PartyRole | "">("");
  const [onlyActive, setOnlyActive] = useState(true);
  const [offset, setOffset] = useState(0);

  const [form, setForm] = useState<PartyFormInput | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const result = await listParties(
          { role: role || undefined, active: onlyActive ? true : undefined, search: query || undefined, limit: PAGE_SIZE, offset },
          signal,
        );
        setParties(result.data);
        setTotal(result.total);
      } catch (err) {
        if (signal?.aborted) return;
        setError(loadErrorMessage(err));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [role, onlyActive, query, offset],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  function startCreate() {
    setEditingId(null);
    setForm({ ...EMPTY_PARTY_FORM });
    setFormError(null);
  }

  function startEdit(party: Party) {
    setEditingId(party.id);
    setForm(formFromParty(party));
    setFormError(null);
  }

  function setField<K extends keyof PartyFormInput>(key: K, value: PartyFormInput[K]) {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    const mode = editingId === null ? "create" : "edit";
    const problem = validatePartyForm(form, mode);
    setFormError(problem);
    if (problem) return;
    setSaving(true);
    try {
      if (editingId === null) await createParty(buildCreateBody(form));
      else await updateParty(editingId, buildUpdateBody(form));
      setForm(null);
      setEditingId(null);
      await load();
    } catch (err) {
      setFormError(loadErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function exportXlsx() {
    setExporting(true);
    try {
      await downloadPartiesXlsx({ role: role || undefined, active: onlyActive ? true : undefined, search: query || undefined });
    } catch (err) {
      setError(loadErrorMessage(err));
    } finally {
      setExporting(false);
    }
  }

  const hasPrev = offset > 0;
  const hasNext = offset + PAGE_SIZE < total;

  return (
    <EnterpriseRouteGuard>
      <div className="flex flex-col gap-6" data-testid="parties-page">
        <PageHeader
          title="دفتر طرف‌حساب‌ها"
          description="مشتریان و تأمین‌کنندگان در یک فهرست؛ هر طرف‌حساب با یک کد یکتا شناخته می‌شود و حذف نمی‌شود، فقط غیرفعال می‌شود."
          icon={<Users className="size-6" aria-hidden="true" />}
          actions={
            <div className="flex flex-wrap gap-2">
              {canExport && (
                <Button variant="outline" onClick={() => void exportXlsx()} disabled={exporting} data-testid="parties-export">
                  <Download aria-hidden="true" />
                  خروجی اکسل
                </Button>
              )}
              {canWrite && (
                <Button onClick={startCreate} data-testid="parties-new">
                  <Plus aria-hidden="true" />
                  طرف‌حساب جدید
                </Button>
              )}
            </div>
          }
        />

        {form && canWrite && (
          <Card data-testid="party-form-card">
            <CardHeader>
              <CardTitle>{editingId === null ? "طرف‌حساب جدید" : `ویرایش ${form.code}`}</CardTitle>
            </CardHeader>
            <CardContent>
              <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="party-form">
                <div className="grid gap-1">
                  <Label htmlFor="party-code">کد</Label>
                  <Input
                    id="party-code"
                    value={form.code}
                    disabled={editingId !== null}
                    maxLength={64}
                    onChange={(e) => setField("code", e.target.value)}
                    dir="ltr"
                  />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="party-name">نام</Label>
                  <Input id="party-name" value={form.name} maxLength={200} onChange={(e) => setField("name", e.target.value)} />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="party-role">نقش</Label>
                  <select id="party-role" className={SELECT_CLASS} value={form.role} onChange={(e) => setField("role", e.target.value as PartyRole)}>
                    {(Object.keys(ROLE_LABELS) as PartyRole[]).map((key) => (
                      <option key={key} value={key}>
                        {ROLE_LABELS[key]}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="party-national">شناسه ملی</Label>
                  <Input id="party-national" inputMode="numeric" value={form.nationalId} onChange={(e) => setField("nationalId", e.target.value)} dir="ltr" />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="party-economic">کد اقتصادی</Label>
                  <Input id="party-economic" inputMode="numeric" value={form.economicCode} onChange={(e) => setField("economicCode", e.target.value)} dir="ltr" />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="party-phone">تلفن</Label>
                  <Input id="party-phone" inputMode="tel" value={form.phone} onChange={(e) => setField("phone", e.target.value)} dir="ltr" />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="party-email">ایمیل</Label>
                  <Input id="party-email" type="email" value={form.email} onChange={(e) => setField("email", e.target.value)} dir="ltr" />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="party-credit">سقف اعتبار (ریال)</Label>
                  <Input id="party-credit" inputMode="decimal" value={form.creditLimit} onChange={(e) => setField("creditLimit", e.target.value)} dir="ltr" />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="party-group">گروه مشتری</Label>
                  <select id="party-group" className={SELECT_CLASS} value={form.customerGroup} onChange={(e) => setField("customerGroup", e.target.value as CustomerGroup)}>
                    {(Object.keys(GROUP_LABELS) as CustomerGroup[]).map((key) => (
                      <option key={key} value={key}>
                        {GROUP_LABELS[key]}
                      </option>
                    ))}
                  </select>
                </div>
                <label className="flex items-center gap-2 text-sm sm:col-span-2 lg:col-span-3">
                  <input type="checkbox" checked={form.active} onChange={(e) => setField("active", e.target.checked)} />
                  فعال
                </label>
                <div className="flex flex-wrap gap-2 sm:col-span-2 lg:col-span-3">
                  <Button type="submit" disabled={saving} data-testid="party-submit">
                    {saving ? "در حال ثبت..." : "ثبت"}
                  </Button>
                  <Button type="button" variant="outline" onClick={() => setForm(null)}>
                    انصراف
                  </Button>
                </div>
                {formError && (
                  <p className="text-sm text-destructive sm:col-span-2 lg:col-span-3" role="alert" data-testid="party-form-error">
                    {formError}
                  </p>
                )}
              </form>
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <form
              className="flex flex-col gap-2 sm:flex-row sm:items-end"
              onSubmit={(event) => {
                event.preventDefault();
                setOffset(0);
                setQuery(search.trim());
              }}
            >
              <div className="grid min-w-0 flex-1 gap-1">
                <Label htmlFor="party-search">جست‌وجو در کد یا نام</Label>
                <Input id="party-search" maxLength={100} value={search} onChange={(e) => setSearch(e.target.value)} data-testid="parties-search" />
              </div>
              <div className="grid gap-1">
                <Label htmlFor="party-role-filter">نقش</Label>
                <select
                  id="party-role-filter"
                  className={SELECT_CLASS}
                  value={role}
                  onChange={(e) => {
                    setOffset(0);
                    setRole(e.target.value as PartyRole | "");
                  }}
                  data-testid="parties-role-filter"
                >
                  {ROLE_FILTERS.map((filter) => (
                    <option key={filter.value} value={filter.value}>
                      {filter.label}
                    </option>
                  ))}
                </select>
              </div>
              <label className="flex items-center gap-2 pb-1 text-sm">
                <input
                  type="checkbox"
                  checked={onlyActive}
                  onChange={(e) => {
                    setOffset(0);
                    setOnlyActive(e.target.checked);
                  }}
                />
                فقط فعال‌ها
              </label>
              <Button type="submit" variant="secondary">
                جست‌وجو
              </Button>
            </form>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <ErrorNotice title="خطا در دریافت طرف‌حساب‌ها" message={error} />
            {loading ? (
              <p className="text-sm text-muted-foreground" role="status" data-testid="parties-loading">
                در حال بارگذاری...
              </p>
            ) : !error && parties.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="parties-empty">
                طرف‌حسابی با این فیلتر پیدا نشد.
              </p>
            ) : (
              !error && (
                <>
                  <Table data-testid="parties-table">
                    <TableHeader>
                      <TableRow>
                        <TableHead>کد</TableHead>
                        <TableHead>نام</TableHead>
                        <TableHead>نقش</TableHead>
                        <TableHead>گروه</TableHead>
                        <TableHead>تلفن</TableHead>
                        <TableHead>وضعیت</TableHead>
                        {canWrite && <TableHead />}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {parties.map((party) => (
                        <TableRow key={party.id} data-testid={`party-row-${party.id}`}>
                          <TableCell dir="ltr" className="text-start">
                            {party.code}
                          </TableCell>
                          <TableCell>{party.name}</TableCell>
                          <TableCell>{roleLabel(party.role)}</TableCell>
                          <TableCell>{groupLabel(party.customerGroup)}</TableCell>
                          <TableCell dir="ltr" className="text-start">
                            {party.phone ?? "-"}
                          </TableCell>
                          <TableCell>
                            <Badge variant={party.active ? "default" : "secondary"}>{party.active ? "فعال" : "غیرفعال"}</Badge>
                          </TableCell>
                          {canWrite && (
                            <TableCell>
                              <Button size="sm" variant="outline" onClick={() => startEdit(party)} data-testid={`party-edit-${party.id}`}>
                                ویرایش
                              </Button>
                            </TableCell>
                          )}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  <div className="mt-3 flex items-center justify-between text-sm text-muted-foreground">
                    <span>
                      {formatNumber(offset + 1)} تا {formatNumber(offset + parties.length)} از {formatNumber(total)}
                    </span>
                    <span className="flex gap-2">
                      <Button size="sm" variant="outline" disabled={!hasPrev} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>
                        قبلی
                      </Button>
                      <Button size="sm" variant="outline" disabled={!hasNext} onClick={() => setOffset(offset + PAGE_SIZE)}>
                        بعدی
                      </Button>
                    </span>
                  </div>
                </>
              )
            )}
          </CardContent>
        </Card>
      </div>
    </EnterpriseRouteGuard>
  );
}
