import { FinanceLanguage } from './finance-context';

/** Column and message labels of the finance assistant, per answer language. */
export type FinanceLabelKey =
  | 'metric'
  | 'value'
  | 'account'
  | 'debit'
  | 'credit'
  | 'party'
  | 'balance'
  | 'bucket'
  | 'amount'
  | 'count'
  | 'vat'
  | 'currency'
  | 'period'
  | 'rate'
  | 'invoices'
  | 'oldestOpen';

const LABELS: Record<FinanceLanguage, Record<FinanceLabelKey, string>> = {
  fa: {
    metric: 'شاخص',
    value: 'مقدار',
    account: 'حساب',
    debit: 'بدهکار',
    credit: 'بستانکار',
    party: 'طرف حساب',
    balance: 'مانده',
    bucket: 'سن (روز)',
    amount: 'مبلغ',
    count: 'تعداد',
    vat: 'مالیات ارزش افزوده',
    currency: 'ارز',
    period: 'بازه',
    rate: 'نرخ',
    invoices: 'صورت‌حساب‌ها',
    oldestOpen: 'قدیمی‌ترین مورد باز',
  },
  de: {
    metric: 'Kennzahl',
    value: 'Wert',
    account: 'Konto',
    debit: 'Soll',
    credit: 'Haben',
    party: 'Geschäftspartner',
    balance: 'Saldo',
    bucket: 'Alter (Tage)',
    amount: 'Betrag',
    count: 'Anzahl',
    vat: 'Umsatzsteuer',
    currency: 'Währung',
    period: 'Zeitraum',
    rate: 'Kurs',
    invoices: 'Rechnungen',
    oldestOpen: 'Älteste offene Position',
  },
  en: {
    metric: 'Metric',
    value: 'Value',
    account: 'Account',
    debit: 'Debit',
    credit: 'Credit',
    party: 'Party',
    balance: 'Balance',
    bucket: 'Age (days)',
    amount: 'Amount',
    count: 'Count',
    vat: 'VAT',
    currency: 'Currency',
    period: 'Period',
    rate: 'Rate',
    invoices: 'Invoices',
    oldestOpen: 'Oldest open item',
  },
};

export const label = (language: FinanceLanguage, key: FinanceLabelKey): string => LABELS[language][key];

/** Shown when the model produced numbers that no tool result supports and there is no table to show. */
export const FINANCE_ABSTAIN: Record<FinanceLanguage, string> = {
  fa: 'از این عدد مطمئن نیستم و داده‌ی تأییدشده‌ای برای آن ندارم. پرسش را دقیق‌تر بپرسید.',
  de: 'Dafür liegt mir keine geprüfte Zahl vor, ich bin nicht sicher. Bitte formulieren Sie die Frage genauer.',
  en: 'I do not have a verified figure for that and I am not certain. Please ask more precisely.',
};

/** Shown above the verified table when the written answer was rejected by the number check. */
export const FINANCE_TABLE_ONLY: Record<FinanceLanguage, string> = {
  fa: 'پاسخ نوشتاری تأیید نشد؛ داده‌های تأییدشده در جدول زیر آمده است.',
  de: 'Die Textantwort konnte nicht verifiziert werden; die geprüften Daten stehen in der Tabelle.',
  en: 'The written answer could not be verified; the verified data is in the table.',
};

export const FINANCE_NO_ANSWER: Record<FinanceLanguage, string> = {
  fa: 'پاسخی دریافت نشد.',
  de: 'Keine Antwort erhalten.',
  en: 'No answer received.',
};

export const FINANCE_INCOMPLETE: Record<FinanceLanguage, string> = {
  fa: 'پاسخ کامل در تعداد مراحل مجاز به دست نیامد. پرسش را ساده‌تر کنید.',
  de: 'Die vollständige Antwort war in der erlaubten Schrittzahl nicht möglich. Bitte einfacher fragen.',
  en: 'The full answer was not possible within the allowed steps. Please ask more simply.',
};

/** Message of the 429 answer (the limiter itself speaks Persian). */
export const FINANCE_RATE_LIMITED: Record<FinanceLanguage, string> = {
  fa: 'سقف پرسش در ساعت برای سازمان شما پر شده است.',
  de: 'Das Fragenlimit pro Stunde für Ihr Unternehmen ist erreicht.',
  en: 'The hourly question limit of your company has been reached.',
};

export const FINANCE_LANGUAGE_NAME: Record<FinanceLanguage, string> = {
  fa: 'Persian (Farsi)',
  de: 'German',
  en: 'English',
};

export type FinanceMetricKey =
  | 'revenue'
  | 'costOfSales'
  | 'grossProfit'
  | 'operatingExpenses'
  | 'operatingProfit'
  | 'netProfit'
  | 'cash'
  | 'bank'
  | 'total'
  | 'outputVat'
  | 'inputVat'
  | 'carriedCreditIn'
  | 'payable';

const METRICS: Record<FinanceLanguage, Record<FinanceMetricKey, string>> = {
  fa: {
    revenue: 'درآمد',
    costOfSales: 'بهای تمام‌شده',
    grossProfit: 'سود ناخالص',
    operatingExpenses: 'هزینه‌های عملیاتی',
    operatingProfit: 'سود عملیاتی',
    netProfit: 'سود خالص',
    cash: 'صندوق',
    bank: 'بانک',
    total: 'جمع',
    outputVat: 'مالیات فروش',
    inputVat: 'مالیات خرید',
    carriedCreditIn: 'اعتبار منتقل‌شده',
    payable: 'قابل پرداخت',
  },
  de: {
    revenue: 'Umsatzerlöse',
    costOfSales: 'Herstellungskosten',
    grossProfit: 'Rohertrag',
    operatingExpenses: 'Betriebsausgaben',
    operatingProfit: 'Betriebsergebnis',
    netProfit: 'Jahresüberschuss',
    cash: 'Kasse',
    bank: 'Bank',
    total: 'Summe',
    outputVat: 'Umsatzsteuer',
    inputVat: 'Vorsteuer',
    carriedCreditIn: 'Vorgetragenes Guthaben',
    payable: 'Zahllast',
  },
  en: {
    revenue: 'Revenue',
    costOfSales: 'Cost of sales',
    grossProfit: 'Gross profit',
    operatingExpenses: 'Operating expenses',
    operatingProfit: 'Operating profit',
    netProfit: 'Net profit',
    cash: 'Cash',
    bank: 'Bank',
    total: 'Total',
    outputVat: 'Output VAT',
    inputVat: 'Input VAT',
    carriedCreditIn: 'Credit carried in',
    payable: 'Payable',
  },
};

export const metricLabel = (language: FinanceLanguage, key: FinanceMetricKey): string => METRICS[language][key];
