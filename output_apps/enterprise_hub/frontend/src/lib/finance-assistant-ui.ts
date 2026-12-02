import { formatMoneyRial } from "./fa-format.ts";
import type { FinanceCell, FinanceLanguage, FinanceTableColumn } from "../types/finance-assistant";

/** Panel texts per language. The app itself is Persian; a DE-pack company gets German or English. */
export interface FinanceUiText {
  title: string;
  subtitle: string;
  placeholder: string;
  send: string;
  micStart: string;
  micStop: string;
  recording: string;
  transcribing: string;
  micUnsupported: string;
  micDenied: string;
  micFailed: string;
  thinking: string;
  errorTitle: string;
  readOnlyNote: string;
  period: string;
  asOf: string;
  open: string;
  close: string;
  suggestions: string[];
}

export const FINANCE_UI: Record<FinanceLanguage, FinanceUiText> = {
  fa: {
    title: "دستیار مالی",
    subtitle: "پرسش مالی خود را بنویسید یا بگویید. دستیار فقط می‌خواند و هیچ سندی ثبت نمی‌کند.",
    placeholder: "مثلاً: سود این ماه چقدر بود؟",
    send: "ارسال",
    micStart: "ضبط پرسش صوتی",
    micStop: "پایان ضبط",
    recording: "در حال ضبط…",
    transcribing: "در حال تبدیل صدا به متن…",
    micUnsupported: "این مرورگر ضبط صدا را پشتیبانی نمی‌کند.",
    micDenied: "دسترسی به میکروفون داده نشد.",
    micFailed: "ضبط یا تبدیل صدا انجام نشد. دوباره تلاش کنید یا تایپ کنید.",
    thinking: "در حال خواندن داده‌ها…",
    errorTitle: "پاسخ دریافت نشد",
    readOnlyNote: "فقط‌خواندنی؛ اعداد از دفتر کل خوانده می‌شوند.",
    period: "بازه",
    asOf: "تاریخ داده",
    open: "باز کردن دستیار مالی",
    close: "بستن",
    suggestions: [
      "نرخ دلار امروز چند است؟",
      "سود این ماه چقدر بود؟",
      "پنج بدهکار اول چه کسانی هستند؟",
      "موجودی نقد چقدر است؟",
      "مطالبات پرداخت‌نشده بیش از ۳۰ روز؟",
      "مالیات ارزش افزوده قابل پرداخت این فصل؟",
    ],
  },
  de: {
    title: "Finanzassistent",
    subtitle: "Stellen Sie Ihre Finanzfrage per Text oder Sprache. Der Assistent liest nur und bucht nichts.",
    placeholder: "z. B.: Wie hoch war der Gewinn diesen Monat?",
    send: "Senden",
    micStart: "Sprachfrage aufnehmen",
    micStop: "Aufnahme beenden",
    recording: "Aufnahme läuft…",
    transcribing: "Sprache wird in Text umgewandelt…",
    micUnsupported: "Dieser Browser unterstützt keine Audioaufnahme.",
    micDenied: "Zugriff auf das Mikrofon wurde nicht erlaubt.",
    micFailed: "Aufnahme oder Umwandlung fehlgeschlagen. Bitte erneut versuchen oder tippen.",
    thinking: "Daten werden gelesen…",
    errorTitle: "Keine Antwort erhalten",
    readOnlyNote: "Nur lesend; Zahlen stammen aus dem Hauptbuch.",
    period: "Zeitraum",
    asOf: "Datenstand",
    open: "Finanzassistent öffnen",
    close: "Schließen",
    suggestions: [
      "Wie ist der Dollarkurs heute?",
      "Wie hoch war der Gewinn diesen Monat?",
      "Die fünf größten Schuldner?",
      "Wie hoch ist der Kassenbestand?",
      "Offene Forderungen über 30 Tage?",
      "Zahllast Umsatzsteuer dieses Quartal?",
    ],
  },
  en: {
    title: "Finance assistant",
    subtitle: "Ask your finance question by typing or speaking. The assistant only reads and never posts entries.",
    placeholder: "e.g. What was our profit this month?",
    send: "Send",
    micStart: "Record a voice question",
    micStop: "Stop recording",
    recording: "Recording…",
    transcribing: "Turning speech into text…",
    micUnsupported: "This browser cannot record audio.",
    micDenied: "Microphone access was not allowed.",
    micFailed: "Recording or transcription failed. Try again or type.",
    thinking: "Reading the data…",
    errorTitle: "No answer received",
    readOnlyNote: "Read-only; figures come from the general ledger.",
    period: "Period",
    asOf: "Data as of",
    open: "Open finance assistant",
    close: "Close",
    suggestions: [
      "What is the dollar rate today?",
      "What was our profit this month?",
      "Top 5 debtors?",
      "What is our cash balance?",
      "Unpaid invoices over 30 days?",
      "VAT payable this quarter?",
    ],
  },
};

/** Cell text for a table column, formatted with Intl for the locale of the company. */
export function formatFinanceCell(
  value: FinanceCell,
  kind: FinanceTableColumn["kind"],
  currency: string,
  locale: string,
): string {
  if (value === null || value === undefined || value === "") return "—";
  // Huge exact amounts arrive as decimal strings: show them untouched instead of rounding.
  if (typeof value === "string") return value;
  try {
    // Rial amounts follow the platform rule (fa-format), never raw Intl.
    if (kind === "money" && currency === "IRR") return formatMoneyRial(value);
    if (kind === "money") {
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency,
        maximumFractionDigits: 2,
      }).format(value);
    }
    if (kind === "int") return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value);
    if (kind === "rate") return new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(value);
  } catch {
    return String(value);
  }
  return String(value);
}

/** Recorder containers the browser may produce, preferring the ones the backend accepts. */
export const RECORDER_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
] as const;

export function pickRecorderMimeType(isSupported: (mime: string) => boolean): string | null {
  return RECORDER_MIME_CANDIDATES.find((mime) => isSupported(mime)) ?? null;
}

/** File name with an extension matching the recorded container. */
export function voiceFileName(mime: string): string {
  if (mime.includes("ogg")) return "question.ogg";
  if (mime.includes("mp4")) return "question.m4a";
  return "question.webm";
}

/** Text direction for a language (the backend also returns it from the country pack). */
export const directionOf = (language: FinanceLanguage): "rtl" | "ltr" => (language === "fa" ? "rtl" : "ltr");
