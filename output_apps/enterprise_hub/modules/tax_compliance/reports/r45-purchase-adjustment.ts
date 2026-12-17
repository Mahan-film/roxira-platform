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

/** Parses major-unit rial string (with up to 2 decimal places per `MONEY_SCALE`) into `bigint` minor units. */
function parseOptionalMinor(raw: string | undefined, label: string): bigint {
  if (raw === undefined || raw.trim() === '') return 0n;
  const trimmed = raw.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) {
    throw new BadRequestException(`${label} باید عدد غیرمنفی معتبر باشد.`);
  }
  // toMinor(string) delegates to parseMinor(), scaling major-unit decimal strings by MONEY_SCALE (2).
  return toMinor(trimmed);
}

/**
 * Enforces the R45 default-pack VAT rule:
 * e-invoice input-credit reductions are forbidden in the manual purchase-decrease adjustment row;
 * only pre-cutover, off-system purchase adjustments are permitted.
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
  if (input.cutoverDate && input.documentDate) {
    const docMs = parseIsoDateUtcMs(input.documentDate, 'manualPurchaseDecreaseDocumentDate');
    const cutoverMs = parseIsoDateUtcMs(input.cutoverDate, 'cutoverDate');
    if (docMs >= cutoverMs) {
      throw new BadRequestException(R45_PRE_CUTOVER_ONLY_MSG);
    }
  }

  return {
    applied: true,
    kind: 'pre_cutover_off_system',
    baseMinor,
    vatMinor,
  };
}
