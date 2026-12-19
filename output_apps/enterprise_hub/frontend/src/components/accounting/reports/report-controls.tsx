"use client";

import { useState } from "react";
import { Download } from "lucide-react";

import { ErrorNotice, loadErrorMessage } from "@/components/app/app-ui";
import { Button } from "@/components/ui/button";
import { JalaliDateInput } from "@/components/ui/jalali-date-input";
import { Label } from "@/components/ui/label";
import { downloadReport } from "@/lib/api/accounting-reports-client";
import type { FiscalYear, ReportQuery } from "@/types/accounting-reports";

export const FIELD_CLASS =
  "h-9 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function PeriodControls({
  years,
  query,
  onChange,
}: {
  years: FiscalYear[];
  query: ReportQuery;
  onChange: (next: ReportQuery) => void;
}) {
  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="grid gap-1">
        <Label htmlFor="report-year">سال مالی</Label>
        <select
          id="report-year"
          data-testid="report-fiscal-year"
          className={FIELD_CLASS}
          value={query.fiscalYearId ?? ""}
          onChange={(event) =>
            onChange({ ...query, fiscalYearId: event.target.value ? Number(event.target.value) : undefined })
          }
        >
          <option value="">دوره دلخواه</option>
          {years.map((year) => (
            <option key={year.id} value={year.id}>
              {year.name}
            </option>
          ))}
        </select>
      </div>
      <div className="grid gap-1">
        <Label htmlFor="report-from">از تاریخ</Label>
        <JalaliDateInput
          id="report-from"
          value={query.from ?? ""}
          onChange={(from) => onChange({ ...query, from: from || undefined })}
        />
      </div>
      <div className="grid gap-1">
        <Label htmlFor="report-to">تا تاریخ</Label>
        <JalaliDateInput
          id="report-to"
          value={query.to ?? ""}
          onChange={(to) => onChange({ ...query, to: to || undefined })}
        />
      </div>
    </div>
  );
}

export const EXPORT_FORMATS = ["xlsx", "pdf", "csv", "docx", "md", "json"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_STRINGS = {
  fa: {
    label: "قالب خروجی",
    download: "دریافت",
    error: "خروجی ساخته نشد",
    formats: {
      xlsx: "اکسل (XLSX)",
      pdf: "پی‌دی‌اف (PDF)",
      csv: "CSV (UTF-8)",
      docx: "ورد (DOCX)",
      md: "مارک‌دان (Markdown)",
      json: "JSON",
    } satisfies Record<ExportFormat, string>,
  },
  en: {
    label: "Export format",
    download: "Download",
    error: "Export failed",
    formats: {
      xlsx: "Excel (XLSX)",
      pdf: "PDF",
      csv: "CSV (UTF-8)",
      docx: "Word (DOCX)",
      md: "Markdown",
      json: "JSON",
    } satisfies Record<ExportFormat, string>,
  },
} as const;

export function ExportButtons({
  report,
  query,
  disabled,
}: {
  report: string;
  query: Record<string, string | number | undefined>;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [format, setFormat] = useState<ExportFormat>("xlsx");
  const lang = typeof document !== "undefined" && document.documentElement.lang.startsWith("en") ? "en" : "fa";
  const t = EXPORT_STRINGS[lang];

  async function run() {
    setBusy(true);
    setError(null);
    try {
      await downloadReport(report, format, query);
    } catch (err) {
      setError(loadErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-2" data-testid="report-export">
      <div className="flex items-center gap-2">
        <select
          aria-label={t.label}
          data-testid="report-export-format"
          className={FIELD_CLASS}
          value={format}
          disabled={busy || disabled}
          onChange={(event) => setFormat(event.target.value as ExportFormat)}
        >
          {EXPORT_FORMATS.map((value) => (
            <option key={value} value={value}>
              {t.formats[value]}
            </option>
          ))}
        </select>
        <Button
          variant="outline"
          size="sm"
          data-testid="report-export-download"
          disabled={busy || disabled}
          onClick={run}
        >
          <Download aria-hidden="true" />
          {t.download}
        </Button>
      </div>
      <ErrorNotice title={t.error} message={error} />
    </div>
  );
}
