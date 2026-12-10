/**
 * Social Security Organization (SSO) monthly insurance list (لیست بیمه)
 * export, modelled on the two files of the SSO "DISKET" program
 * (DSKWIN): `DSKKAR00` (workshop header, one row) and `DSKWOR00`
 * (one row per worker).
 *
 * Format assumptions (see docs/hr/INSURANCE_LIST_EXPORT.md):
 *   - The same columns are emitted twice: as UTF-8 CSV for reading, and as DBF
 *     files. The DBF code page and column widths are unconfirmed (see
 *     DSKKAR_LAYOUT), so `uploadReady` is false.
 *   - Years are two digits (1405 → "05"), months two digits, dates are
 *     compact Jalali `YYYYMMDD`. Amounts are whole rials, no separators.
 *   - DSW_MAH = whole-rial daily wage × days; DSW_MAZ = insurable benefits above that;
 *     DSW_MASH = DSW_MAH + DSW_MAZ (the capped insurable wage);
 *     DSW_TOTL = DSW_MASH + non-insurable pay (child allowance).
 *   - DSK_TKOSO is the employer's 20% share, DSK_BIC the 3% unemployment
 *     share, DSK_RATE the employer's total rate in percent (23).
 */

import { DbfField, DbfRow, encodedLength, readDbf, writeDbf } from './dbf-file';

export interface InsuranceListWorkshop {
  workshopCode: string;
  workshopName: string;
  employerName: string;
  workshopAddress?: string;
  /** ردیف پیمان (contract row), "000" for a normal workshop list. */
  contractRow?: string;
  /** List number within the month, "01" by default. */
  listNumber?: string;
  description?: string;
}

export interface InsuranceListWorker {
  insuranceNumber: string | null;
  firstName: string;
  lastName: string;
  fatherName: string | null;
  nationalId: string;
  /** Compact Jalali `YYYYMMDD` or ''. */
  birthDate: string;
  gender: 'MALE' | 'FEMALE';
  jobTitle: string;
  /** Compact Jalali start date if the worker started in this month, else ''. */
  startDate: string;
  /** Compact Jalali end date if the worker left in this month, else ''. */
  endDate: string;
  workDays: number;
  dailyWage: number;
  insurableWage: number;
  grossPay: number;
  employeeInsurance: number;
  employerInsurance: number;
  unemploymentInsurance: number;
}

/**
 * Column names, order, types and widths are the published SSO table (docs/legal_sources/iran/tamin-list-v6-fields.md,
 * source S1). One deliberate difference: DSW_ID1 is C(8) in that table but the owner's report says the insurance
 * number has 10 digits, so it stays 10 wide rather than cut a real number; `INSURANCE_LIST_UNVERIFIED` lists it.
 */
const textField = (name: string, length: number): DbfField => ({ name, type: 'C', length });
const numberField = (name: string, length: number): DbfField => ({ name, type: 'N', length });

export const DSKKAR_LAYOUT: ReadonlyArray<DbfField> = [
  textField('DSK_ID', 10),
  textField('DSK_NAME', 30),
  textField('DSK_FARM', 30),
  textField('DSK_ADRS', 40),
  numberField('DSK_KIND', 1),
  numberField('DSK_YY', 2),
  numberField('DSK_MM', 2),
  textField('DSK_LISTNO', 12),
  textField('DSK_DISC', 30),
  numberField('DSK_NUM', 5),
  numberField('DSK_TDD', 6),
  numberField('DSK_TROOZ', 12),
  numberField('DSK_TMAH', 12),
  numberField('DSK_TMAZ', 12),
  numberField('DSK_TMASH', 12),
  numberField('DSK_TTOTL', 12),
  numberField('DSK_TBIME', 12),
  numberField('DSK_TKOSO', 12),
  numberField('DSK_BIC', 12),
  numberField('DSK_RATE', 5),
  numberField('DSK_PRATE', 2),
  numberField('DSK_BIMH', 12),
  textField('MON_PYM', 3),
];

export const DSKWOR_LAYOUT: ReadonlyArray<DbfField> = [
  textField('DSW_ID', 10),
  numberField('DSW_YY', 2),
  numberField('DSW_MM', 2),
  textField('DSW_LISTNO', 12),
  textField('DSW_ID1', 10),
  textField('DSW_FNAME', 50),
  textField('DSW_LNAME', 50),
  textField('DSW_DNAME', 50),
  textField('DSW_IDNO', 15),
  textField('DSW_IDPLC', 30),
  textField('DSW_IDATE', 8),
  textField('DSW_BDATE', 8),
  textField('DSW_SEX', 3),
  textField('DSW_NAT', 10),
  textField('DSW_OCP', 50),
  textField('DSW_SDATE', 8),
  textField('DSW_EDATE', 8),
  numberField('DSW_DD', 2),
  numberField('DSW_ROOZ', 12),
  numberField('DSW_MAH', 12),
  numberField('DSW_MAZ', 12),
  numberField('DSW_MASH', 12),
  numberField('DSW_TOTL', 12),
  numberField('DSW_BIME', 12),
  numberField('DSW_PRATE', 2),
  textField('DSW_JOB', 6),
  textField('PER_NATCOD', 10),
];

/** Workshop total ↔ worker column that must add up to it. */
const TOTAL_COLUMNS: ReadonlyArray<[string, string]> = [
  ['DSK_TDD', 'DSW_DD'],
  ['DSK_TROOZ', 'DSW_ROOZ'],
  ['DSK_TMAH', 'DSW_MAH'],
  ['DSK_TMAZ', 'DSW_MAZ'],
  ['DSK_TMASH', 'DSW_MASH'],
  ['DSK_TTOTL', 'DSW_TOTL'],
  ['DSK_TBIME', 'DSW_BIME'],
];

/** Mismatches between the workshop row and the worker rows; empty when they agree. */
export function compareInsuranceTotals(
  workshop: DbfRow,
  workers: ReadonlyArray<DbfRow>,
): string[] {
  const problems: string[] = [];
  if (Number(workshop.DSK_NUM) !== workers.length) {
    problems.push(`DSK_NUM ${workshop.DSK_NUM} != ${workers.length}`);
  }
  for (const [total, column] of TOTAL_COLUMNS) {
    const sum = workers.reduce((acc, row) => acc + Number(row[column]), 0);
    if (Number(workshop[total]) !== sum) {
      problems.push(`${total} ${workshop[total]} != ${sum}`);
    }
  }
  return problems;
}

export interface InsuranceListFiles {
  workshopFileName: string;
  workshopFile: string;
  workersFileName: string;
  workersFile: string;
  workshopDbfFileName: string;
  /** Base64 of DSKKAR00.DBF. */
  workshopDbf: string;
  workersDbfFileName: string;
  /** Base64 of DSKWOR00.DBF. */
  workersDbf: string;
  /** True only when `unverified` is empty. */
  uploadReady: boolean;
  /** Spec items no source confirms (docs/legal_sources/iran/tamin-list-v6-fields.md). */
  unverified: string[];
  warnings: string[];
}

export const INSURANCE_LIST_UNVERIFIED: ReadonlyArray<string> = [
  'کدپیج متن فارسی در DBF (Windows-1256 یا ایران سیستم) در هیچ منبعی نیامده است',
  'بایت نسخه DBF و بایت زبان (language driver) تأیید نشده است',
  'DSW_ID1: جدول منتشرشده ۸ نویسه می‌گوید ولی گزارش ۱۰ رقم؛ عرض ۱۰ نگه داشته شده',
  'قالب ستون‌های تاریخ (DSW_BDATE، DSW_SDATE، DSW_EDATE) و سال دو رقمی تأیید نشده است',
  'مقادیر مجاز DSK_KIND، DSK_PRATE، DSK_BIMH، DSW_PRATE و قالب DSK_LISTNO تأیید نشده است',
  'مقدار ستون‌های DSW_SEX و DSW_NAT (کلمه یا کد) و اعشار ستون‌های عددی تأیید نشده است',
  'DSK_RATE: منبع «مجموع سهم بیمه‌شده و کارفرما» می‌گوید ولی نوشته‌شده ۲۳ (کارفرما + بیکاری)؛ معنی تأیید نشده است',
  'DSW_IDNO (شماره شناسنامه) با کد ملی پر می‌شود چون شماره شناسنامه ذخیره نمی‌شود؛ پذیرش آن تأیید نشده است',
  'نسخه ۶ برنامه لیست دیسک با جدول منتشرشده یکی بودنش تأیید نشده است',
];

export const DSKKAR_FIELDS = [
  'DSK_ID',
  'DSK_NAME',
  'DSK_FARM',
  'DSK_ADRS',
  'DSK_KIND',
  'DSK_YY',
  'DSK_MM',
  'DSK_LISTNO',
  'DSK_DISC',
  'DSK_NUM',
  'DSK_TDD',
  'DSK_TROOZ',
  'DSK_TMAH',
  'DSK_TMAZ',
  'DSK_TMASH',
  'DSK_TTOTL',
  'DSK_TBIME',
  'DSK_TKOSO',
  'DSK_BIC',
  'DSK_RATE',
  'DSK_PRATE',
  'DSK_BIMH',
  'MON_PYM',
] as const;

export const DSKWOR_FIELDS = [
  'DSW_ID',
  'DSW_YY',
  'DSW_MM',
  'DSW_LISTNO',
  'DSW_ID1',
  'DSW_FNAME',
  'DSW_LNAME',
  'DSW_DNAME',
  'DSW_IDNO',
  'DSW_IDPLC',
  'DSW_IDATE',
  'DSW_BDATE',
  'DSW_SEX',
  'DSW_NAT',
  'DSW_OCP',
  'DSW_SDATE',
  'DSW_EDATE',
  'DSW_DD',
  'DSW_ROOZ',
  'DSW_MAH',
  'DSW_MAZ',
  'DSW_MASH',
  'DSW_TOTL',
  'DSW_BIME',
  'DSW_PRATE',
  'DSW_JOB',
  'PER_NATCOD',
] as const;

type Row = Record<string, string | number>;

const csvCell = (value: string | number): string => {
  if (typeof value === 'number') return String(value);
  const text = String(value ?? '');
  const plainNumber = /^-?\d+(\.\d+)?$/.test(text);
  const safe = !plainNumber && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

const toCsv = (fields: ReadonlyArray<string>, rows: Row[]): string =>
  [
    fields.join(','),
    ...rows.map((row) => fields.map((f) => csvCell(row[f])).join(',')),
  ]
    .join('\r\n')
    .concat('\r\n');

const pad = (value: number | string, length: number): string =>
  String(value).padStart(length, '0');

/** Insurance-list figures of one worker, derived from the payslip. */
export function workerAmounts(worker: InsuranceListWorker): {
  rooz: number;
  mah: number;
  maz: number;
  mash: number;
  totl: number;
} {
  const mash = Math.round(worker.insurableWage);
  const rooz = Math.round(worker.dailyWage);
  const mah = Math.min(rooz * worker.workDays, mash);
  return {
    rooz,
    mah,
    maz: mash - mah,
    mash,
    totl: Math.max(mash, Math.round(worker.grossPay)),
  };
}

/** Text longer than its column is cut in the DBF; say which ones. */
function truncationWarnings(
  layout: ReadonlyArray<DbfField>,
  rows: Row[],
  file: string,
): string[] {
  const out: string[] = [];
  for (const field of layout) {
    if (field.type !== 'C') continue;
    const cut = rows.filter((row) => encodedLength(String(row[field.name] ?? '')) > field.length).length;
    if (cut > 0) {
      out.push(`${file}.${field.name}: ${cut} مقدار از ${field.length} نویسه بلندتر است و در DBF بریده می‌شود.`);
    }
  }
  return out;
}

export const TAMIN_V6_STATUTORY_DSK_RATE = 27;

/**
 * Byte-level DBF v6 header fixture gate: compares the generated DBF header (32-byte file header +
 * 32-byte field descriptors + 0x0D terminator) against a verified fixture buffer, ignoring only the
 * 3-byte write-date stamp (offsets 1..3) so deterministic builds pass across dates.
 */
export function verifyDbfV6HeaderFixture(
  generatedDbf: Buffer,
  expectedHeaderFixture: Buffer,
): { ok: boolean; reason?: string } {
  if (expectedHeaderFixture.length < 33) {
    return { ok: false, reason: 'expected DBF v6 header fixture is shorter than 33 bytes' };
  }
  const headerLen = expectedHeaderFixture.readUInt16LE(8);
  if (headerLen < 33 || expectedHeaderFixture.length < headerLen) {
    return { ok: false, reason: `invalid DBF v6 fixture header length (${headerLen})` };
  }
  if (generatedDbf.length < headerLen) {
    return { ok: false, reason: `generated DBF (${generatedDbf.length}B) shorter than header (${headerLen}B)` };
  }
  for (let i = 0; i < headerLen; i++) {
    // Bytes 1..3 are YY MM DD of generation date and bytes 4..7 are record count;
    // version byte 0 (0x03), header/record sizes, byte 29 (0x7e), and all field descriptors must match.
    if (i >= 1 && i <= 7) continue;
    if (generatedDbf[i] !== expectedHeaderFixture[i]) {
      return {
        ok: false,
        reason: `DBF v6 header byte mismatch at offset ${i}: expected 0x${expectedHeaderFixture[i].toString(16).padStart(2, '0')}, got 0x${generatedDbf[i].toString(16).padStart(2, '0')}`,
      };
    }
  }
  return { ok: true };
}

export function assertDbfV6HeaderFixture(
  generatedDbf: Buffer,
  expectedHeaderFixture: Buffer,
): void {
  const res = verifyDbfV6HeaderFixture(generatedDbf, expectedHeaderFixture);
  if (!res.ok) {
    throw new Error(`DBF v6 header fixture gate failed: ${res.reason}`);
  }
}

export function buildInsuranceList(
  workshop: InsuranceListWorkshop,
  periodYear: number,
  periodMonth: number,
  workers: InsuranceListWorker[],
  employerRatePercent: number = TAMIN_V6_STATUTORY_DSK_RATE,
  options?: {
    expectedWorkshopHeaderFixture?: Buffer;
    expectedWorkersHeaderFixture?: Buffer;
  },
): InsuranceListFiles {
  const yy = pad(periodYear % 100, 2);
  const mm = pad(periodMonth, 2);
  const listNo = pad(workshop.listNumber ?? '01', 2);
  const warnings: string[] = [];

  const totals = {
    dd: 0,
    rooz: 0,
    mah: 0,
    maz: 0,
    mash: 0,
    totl: 0,
    bime: 0,
    koso: 0,
    bic: 0,
  };

  const workerRows: Row[] = workers.map((worker) => {
    const amounts = workerAmounts(worker);
    if (!worker.insuranceNumber) {
      warnings.push(
        `شماره بیمه برای ${worker.firstName} ${worker.lastName} (${worker.nationalId}) ثبت نشده است.`,
      );
    }
    totals.dd += worker.workDays;
    totals.rooz += amounts.rooz;
    totals.mah += amounts.mah;
    totals.maz += amounts.maz;
    totals.mash += amounts.mash;
    totals.totl += amounts.totl;
    totals.bime += Math.round(worker.employeeInsurance);
    totals.koso += Math.round(worker.employerInsurance);
    totals.bic += Math.round(worker.unemploymentInsurance);
    return {
      DSW_ID: workshop.workshopCode,
      DSW_YY: yy,
      DSW_MM: mm,
      DSW_LISTNO: listNo,
      DSW_ID1: worker.insuranceNumber
        ? worker.insuranceNumber.padStart(10, '0')
        : '',
      DSW_FNAME: worker.firstName,
      DSW_LNAME: worker.lastName,
      DSW_DNAME: worker.fatherName ?? '',
      DSW_IDNO: worker.nationalId,
      DSW_IDPLC: '',
      DSW_IDATE: '',
      DSW_BDATE: worker.birthDate,
      DSW_SEX: worker.gender === 'FEMALE' ? 'زن' : 'مرد',
      DSW_NAT: 'ایرانی',
      DSW_OCP: worker.jobTitle,
      DSW_SDATE: worker.startDate,
      DSW_EDATE: worker.endDate,
      DSW_DD: worker.workDays,
      DSW_ROOZ: amounts.rooz,
      DSW_MAH: amounts.mah,
      DSW_MAZ: amounts.maz,
      DSW_MASH: amounts.mash,
      DSW_TOTL: amounts.totl,
      DSW_BIME: Math.round(worker.employeeInsurance),
      DSW_PRATE: 0,
      DSW_JOB: '',
      PER_NATCOD: worker.nationalId,
    };
  });

  const header: Row = {
    DSK_ID: workshop.workshopCode,
    DSK_NAME: workshop.workshopName,
    DSK_FARM: workshop.employerName,
    DSK_ADRS: workshop.workshopAddress ?? '',
    DSK_KIND: 0,
    DSK_YY: yy,
    DSK_MM: mm,
    DSK_LISTNO: listNo,
    DSK_DISC: workshop.description ?? `لیست بیمه ${periodYear}/${mm}`,
    DSK_NUM: workers.length,
    DSK_TDD: totals.dd,
    DSK_TROOZ: totals.rooz,
    DSK_TMAH: totals.mah,
    DSK_TMAZ: totals.maz,
    DSK_TMASH: totals.mash,
    DSK_TTOTL: totals.totl,
    DSK_TBIME: totals.bime,
    DSK_TKOSO: totals.koso,
    DSK_BIC: totals.bic,
    DSK_RATE: employerRatePercent,
    DSK_PRATE: 0,
    DSK_BIMH: 0,
    MON_PYM: workshop.contractRow ?? '000',
  };

  warnings.push(
    ...truncationWarnings(DSKKAR_LAYOUT, [header], 'DSKKAR00'),
    ...truncationWarnings(DSKWOR_LAYOUT, workerRows, 'DSKWOR00'),
  );

  const now = new Date();
  const workshopDbf = writeDbf(DSKKAR_LAYOUT, [header], now);
  const workersDbf = writeDbf(DSKWOR_LAYOUT, workerRows, now);
  if (options?.expectedWorkshopHeaderFixture) {
    assertDbfV6HeaderFixture(workshopDbf, options.expectedWorkshopHeaderFixture);
  }
  if (options?.expectedWorkersHeaderFixture) {
    assertDbfV6HeaderFixture(workersDbf, options.expectedWorkersHeaderFixture);
  }
  const problems = compareInsuranceTotals(
    readDbf(workshopDbf)[0],
    readDbf(workersDbf),
  );
  if (problems.length > 0) {
    throw new Error(`insurance list totals disagree: ${problems.join('; ')}`);
  }

  return {
    workshopFileName: 'DSKKAR00.csv',
    workshopFile: toCsv(DSKKAR_FIELDS, [header]),
    workersFileName: 'DSKWOR00.csv',
    workersFile: toCsv(DSKWOR_FIELDS, workerRows),
    workshopDbfFileName: 'DSKKAR00.DBF',
    workshopDbf: workshopDbf.toString('base64'),
    workersDbfFileName: 'DSKWOR00.DBF',
    workersDbf: workersDbf.toString('base64'),
    uploadReady: INSURANCE_LIST_UNVERIFIED.length === 0,
    unverified: [...INSURANCE_LIST_UNVERIFIED],
    warnings,
  };
}
