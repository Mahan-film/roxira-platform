import { BadRequestException } from '@nestjs/common';
import { toMinor } from '../../accounting/money';

export type ManualPurchaseDecreaseKind = 'pre_cutover_off_system' | 'einvoice' | 'post_cutover';

export interface ManualPurchaseDecreaseInput {
  baseAmount?: string;
  vatAmount?: string;
  kind?: ManualPurchaseDecreaseKind;
  hasTaxId?: boolean;
  documentDate?: string;
  cutoverDate?: string;
}

export interface ValidatedManualPurchaseDecrease {
  applied: boolean;
  kind: 'pre_cutover_off_system' | null;
  baseMinor: bigint;
  vatMinor: bigint;
}

const R45_EINVOICE_BAN_MSG =
  'کاهش اعتبار مالیاتی صورتحساب‌های الکترونیکی در ردیف تعدیل دستی مجاز نیست؛ فقط از طریق صورتحساب اصلاحی یا برگشتی الکترونیکی اعمال می‌شود (قانون R45).';

const R45_PRE_CUTOVER_ONLY_MSG =
  'ردیف تعدیل دستی کاهش خرید فقط برای اسناد پیش از تاریخ استقرار صورتحساب الکترونیکی و خارج از سامانه مجاز است (قانون R45).';

const INTEGER_RIAL_PATTERN = /^\d{1,16}$/;

/**
 * Parses a non-negative integer whole-Rial string (`^\d{1,16}$`; decimals are rejected)
 * into exact `bigint` ledger minor units via `toMinor(trimmed)` (`MONEY_SCALE = 2`, i.e.,
 * 1 whole Rial = 100n ledger minor units, aligned with `SeasonalReportService` and
 * `InvoicePostingService`).
 */
function parseOptionalMinor(raw: string | undefined, label: string): bigint {
  if (raw === undefined || raw.trim() === '') return 0n;
  const trimmed = raw.trim();
  if (!INTEGER_RIAL_PATTERN.test(trimmed)) {
    throw new BadRequestException(`${label} باید عدد صحیح غیرمنفی (ریال کامل، حداکثر ۱۶ رقم) باشد.`);
  }
  // Whole-Rial integer string -> exact bigint ledger minor units (no decimals, no float math).
  return toMinor(trimmed);
}

/**
 * Parses a Gregorian `YYYY-MM-DD` date string strictly as UTC midnight milliseconds
 * (rejecting invalid calendar dates such as `2026-02-30`).
 */
function parseIsoDateUtcMs(raw: string, label: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) {
    throw new BadRequestException(`${label} must be a valid YYYY-MM-DD date.`);
  }
  const y = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const ms = Date.UTC(y, month - 1, day);
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw new BadRequestException(`${label} is not a valid calendar date.`);
  }
  return ms;
}

/**
 * Enforces the R45 default-pack VAT rule:
 * e-invoice input-credit reductions are forbidden in the manual purchase-decrease adjustment row;
 * only pre-cutover, off-system purchase adjustments (with both Gregorian `documentDate` and
 * `cutoverDate` present and `documentDate < cutoverDate`) are permitted.
 */
export function validateManualPurchaseDecreaseAdjustment(
  input?: ManualPurchaseDecreaseInput,
): ValidatedManualPurchaseDecrease {
  if (!input) {
    return { applied: false, kind: null, baseMinor: 0n, vatMinor: 0n };
  }
  const baseMinor = parseOptionalMinor(input.baseAmount, 'مبلغ مشمول تعدیل دستی');
  const vatMinor = parseOptionalMinor(input.vatAmount, 'مالیات تعدیل دستی');

  if (baseMinor === 0n && vatMinor === 0n) {
    return { applied: false, kind: null, baseMinor: 0n, vatMinor: 0n };
  }

  if (input.hasTaxId === true) {
    throw new BadRequestException(R45_EINVOICE_BAN_MSG);
  }
  if (input.kind === 'einvoice' || input.kind === 'post_cutover') {
    throw new BadRequestException(R45_EINVOICE_BAN_MSG);
  }
  if (input.kind !== 'pre_cutover_off_system') {
    throw new BadRequestException(R45_PRE_CUTOVER_ONLY_MSG);
  }
  if (!input.documentDate?.trim() || !input.cutoverDate?.trim()) {
    throw new BadRequestException(
      'برای تعدیل دستی پیش از استقرار، هر دو تاریخ documentDate و cutoverDate الزامی است (قانون R45).',
    );
  }
  const docMs = parseIsoDateUtcMs(input.documentDate, 'manualPurchaseDecreaseDocumentDate');
  const cutoverMs = parseIsoDateUtcMs(input.cutoverDate, 'cutoverDate');
  if (docMs >= cutoverMs) {
    throw new BadRequestException(R45_PRE_CUTOVER_ONLY_MSG);
  }

  return {
    applied: true,
    kind: 'pre_cutover_off_system',
    baseMinor,
    vatMinor,
  };
}
