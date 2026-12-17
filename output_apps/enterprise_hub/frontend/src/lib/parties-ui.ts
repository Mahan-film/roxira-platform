import type { CreatePartyBody, CustomerGroup, Party, PartyRole, UpdatePartyBody } from "./api/parties-client.ts";

/** Pure helpers for the parties directory page (no React, no network). */

export const ROLE_LABELS: Record<PartyRole, string> = {
  customer: "مشتری",
  supplier: "تأمین‌کننده",
  both: "مشتری و تأمین‌کننده",
};

export const GROUP_LABELS: Record<CustomerGroup, string> = {
  consumer: "مصرف‌کننده",
  wholesale: "عمده‌فروشی",
  partner: "همکار",
};

export const ROLE_FILTERS: ReadonlyArray<{ value: PartyRole | ""; label: string }> = [
  { value: "", label: "همهٔ نقش‌ها" },
  { value: "customer", label: ROLE_LABELS.customer },
  { value: "supplier", label: ROLE_LABELS.supplier },
];

export function roleLabel(role: PartyRole): string {
  return ROLE_LABELS[role] ?? role;
}

export function groupLabel(group: CustomerGroup): string {
  return GROUP_LABELS[group] ?? group;
}

const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";

/** Persian and Arabic-Indic digits to ASCII, so pasted values pass the backend patterns. */
export function normalizeDigits(value: string): string {
  return value.replace(/[۰-۹٠-٩]/g, (ch) => {
    const fa = PERSIAN_DIGITS.indexOf(ch);
    return String(fa >= 0 ? fa : ARABIC_DIGITS.indexOf(ch));
  });
}

export interface PartyFormInput {
  code: string;
  name: string;
  role: PartyRole;
  nationalId: string;
  economicCode: string;
  phone: string;
  email: string;
  creditLimit: string;
  customerGroup: CustomerGroup;
  active: boolean;
}

export const EMPTY_PARTY_FORM: PartyFormInput = {
  code: "",
  name: "",
  role: "customer",
  nationalId: "",
  economicCode: "",
  phone: "",
  email: "",
  creditLimit: "",
  customerGroup: "consumer",
  active: true,
};

export function formFromParty(party: Party): PartyFormInput {
  return {
    code: party.code,
    name: party.name,
    role: party.role,
    nationalId: party.nationalId ?? "",
    economicCode: party.economicCode ?? "",
    phone: party.phone ?? "",
    email: party.email ?? "",
    creditLimit: party.creditLimit ?? "",
    customerGroup: party.customerGroup,
    active: party.active,
  };
}

/** Same patterns as the backend CreatePartyDto; the server stays the authority. */
export function validatePartyForm(input: PartyFormInput, mode: "create" | "edit"): string | null {
  if (mode === "create") {
    const code = input.code.trim();
    if (!code) return "کد طرف‌حساب را وارد کنید.";
    if (/\s/.test(code)) return "کد طرف‌حساب نباید فاصله داشته باشد.";
    if (code.length > 64) return "کد طرف‌حساب حداکثر ۶۴ نویسه است.";
  }
  if (!input.name.trim()) return "نام طرف‌حساب را وارد کنید.";
  if (input.name.trim().length > 200) return "نام طرف‌حساب حداکثر ۲۰۰ نویسه است.";
  const nationalId = normalizeDigits(input.nationalId.trim());
  if (nationalId && !/^\d{10,11}$/.test(nationalId)) return "شناسه ملی باید ۱۰ یا ۱۱ رقم باشد.";
  const economicCode = normalizeDigits(input.economicCode.trim());
  if (economicCode && !/^\d{10,14}$/.test(economicCode)) return "کد اقتصادی باید ۱۰ تا ۱۴ رقم باشد.";
  const phone = normalizeDigits(input.phone.trim());
  if (phone && !/^\+?\d{8,15}$/.test(phone)) return "شمارهٔ تلفن معتبر نیست.";
  const email = input.email.trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "نشانی ایمیل معتبر نیست.";
  const credit = normalizeAmountText(input.creditLimit);
  if (credit && !/^\d+(\.\d{1,2})?$/.test(credit)) return "سقف اعتبار باید یک مبلغ معتبر باشد.";
  return null;
}

/**
 * The backend CreatePartyDto/UpdatePartyDto take creditLimit as a RIAL decimal string (`^\d+(\.\d{1,2})?$`) and
 * convert to minor units themselves (toMinor), and responses return rial too. So the wire value stays rial text:
 * only digits and separators are normalised here (string ops, no float math); do not pre-convert to minor units.
 */
export function normalizeAmountText(value: string): string {
  return normalizeDigits(value.trim()).replace(/[٫]/g, ".").replace(/[,٬\s]/g, "");
}

function optional(value: string): string | undefined {
  const trimmed = normalizeDigits(value.trim());
  return trimmed ? trimmed : undefined;
}

export function buildCreateBody(input: PartyFormInput): CreatePartyBody {
  const body: CreatePartyBody = {
    code: input.code.trim(),
    name: input.name.trim(),
    role: input.role,
    active: input.active,
    customerGroup: input.customerGroup,
  };
  const nationalId = optional(input.nationalId);
  const economicCode = optional(input.economicCode);
  const phone = optional(input.phone);
  const creditLimit = normalizeAmountText(input.creditLimit) || undefined;
  const email = input.email.trim() || undefined;
  if (nationalId) body.nationalId = nationalId;
  if (economicCode) body.economicCode = economicCode;
  if (phone) body.phone = phone;
  if (email) body.email = email;
  if (creditLimit) body.creditLimit = creditLimit;
  return body;
}

/** The update body never carries the code (it is the party's identity). */
export function buildUpdateBody(input: PartyFormInput): UpdatePartyBody {
  const { code: _code, ...rest } = buildCreateBody(input);
  void _code;
  return rest;
}
