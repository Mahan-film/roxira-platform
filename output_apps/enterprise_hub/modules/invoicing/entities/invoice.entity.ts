import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  ValueTransformer,
} from 'typeorm';
import { Currency } from '../../currency/enums/currency.enum';
import { InvoiceJurisdiction } from '../enums/invoice-jurisdiction.enum';
import {
  EInvoiceType,
  InvoiceDirection,
  InvoiceSubject,
} from '../enums/invoice-kind.enum';
import { InvoiceStatus } from '../enums/invoice-status.enum';

/**
 * اطلاعات هویتی یکی از طرفین صورتحساب (فروشنده یا خریدار).
 * به‌صورت JSONB ذخیره می‌شود تا امکان توسعه خودگردان فیلدهای مالیاتی
 * (بدون Migration ساختاری مجدد) فراهم باشد.
 */
export interface InvoicePartyInfo {
  name: string;
  /** Code of the party record (tafsili). Set by documents created from the sales cycle; posting carries it on the receivable line. */
  partyCode?: string;
  nationalId?: string;
  economicCode?: string;
  registrationNumber?: string;
  address?: string;
  postalCode?: string;
  phone?: string;
  email?: string;
}

/**
 * یک قلم کالا/خدمت در صورتحساب.
 * فیلدهای tax و total در سرویس به‌صورت معتبر محاسبه و جایگزین می‌شوند.
 */
export interface InvoiceItem {
  /** شناسه کالای انبار (اختیاری) — پیوند سطر به `erp_stock_items`. */
  itemId?: number | null;
  /** شناسه یکتای کالا (SKU) در زمان صدور صورتحساب. */
  sku?: string | null;
  /** شناسه ۱۳ رقمی کالا/خدمت در سامانه مودیان (SSTID). */
  taxCode?: string | null;
  /** Legacy alias for taxCode (SSTID). */
  sstid?: string | null;
  description: string;
  quantity: number;
  unitPrice: number;
  /** Total discount of the line: its own discount plus its share of the invoice discount. */
  discount: number;
  /** Part of `discount` that came from the invoice-level discount (absent on older invoices). */
  invoiceDiscountShare?: number;
  /** نرخ مالیات بر ارزش افزوده سطر (نسبت؛ ۰٫۱ = ۱۰٪). */
  vatRate: number;
  tax: number;
  total: number;
  /** On a return: index of the line of the related invoice this line gives back. */
  originalLine?: number;
}

/** بهای تمام‌شده FIFO ثبت‌شده هنگام صدور (واحد: ریال، دو رقم اعشار). */
export interface InvoicePostingMeta {
  /** مجموع بهای کالای جابه‌جا‌شده در این صورتحساب. */
  stockValue: number;
  lines: Array<{
    sku: string;
    quantity: number;
    unitCost: number;
    value: number;
    /** IN = کالا به انبار وارد شد، OUT = خارج شد. */
    moved: 'IN' | 'OUT';
    warehouseId: number | null;
  }>;
  /** Optional fund/cash/bank account code chosen by the user on PATCH invoicing/:id/pay. */
  paymentFundAccountCode?: string;
  /**
   * مبالغ علامت‌دار سند (ریال × ۱۰۰، رشتهٔ عدد صحیح): مطالبه/بدهی، مالیات، خالص کالا و تغییر ارزش موجودی؛ ابطال
   * دقیقاً قرینهٔ همین مقادیر را ثبت می‌کند.
   */
  posted?: { receivable: string; vat: string; net: string; stock: string };
}

/**
 * مبدل ستون‌های numeric درایور Postgres برای جلوگیری از خطای تبدیل شناور و عدم از دست رفتن دقت (LESSONS 8 / LESSONS 28).
 * مقادیر numeric(20,4) رشته خروجی درایور را دقیقاً حفظ کرده و با fail closed در برابر null یا ورودی نامعتبر خطا می‌دهد.
 */
export const numericTransformer: ValueTransformer = {
  to: (value: string | number | null | undefined): string | number | null | undefined => value,
  from: (value: string | number | null | undefined): string => {
    if (value === null || value === undefined) {
      throw new Error('numericTransformer received null or undefined for non-nullable column (LESSONS 28)');
    }
    if (typeof value === 'number') {
      if (Number.isNaN(value)) {
        throw new Error('numericTransformer received NaN; fail closed (LESSONS 28)');
      }
      return String(value);
    }
    const str = String(value).trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(str)) {
      throw new Error(`numericTransformer received malformed numeric "${str}"; fail closed (LESSONS 28)`);
    }
    return str;
  },
};

export const nullableNumericTransformer: ValueTransformer = {
  to: (value: string | number | null | undefined): string | number | null | undefined => value,
  from: (value: string | number | null | undefined): string | null => {
    if (value === null || value === undefined) {
      return null;
    }
    if (typeof value === 'number') {
      if (Number.isNaN(value)) {
        throw new Error('nullableNumericTransformer received NaN; fail closed (LESSONS 28)');
      }
      return String(value);
    }
    const str = String(value).trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(str)) {
      throw new Error(`nullableNumericTransformer received malformed numeric "${str}"; fail closed (LESSONS 28)`);
    }
    return str;
  },
};

/**
 * موجودیت پایگاه‌داده صورتحساب مالیاتی هوشمند (Smart Invoicing).
 * فقط از طریق InvoicingRepository قابل دسترسی است (Rule #3 - AGENTS.md).
 */
@Entity({ name: 'invoices' })
@Index('IDX_invoices_tenant_taxInvoiceNumber', ['tenantId', 'taxInvoiceNumber'], {
  unique: true,
})
@Index('IDX_invoices_tenant_createdAt', ['tenantId', 'createdAt'])
@Index('IDX_invoices_tenant_status', ['tenantId', 'status'])
@Index('IDX_invoices_tenant_branch', ['tenantId', 'branchId'])
export class InvoiceEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** شناسه سازمان مالک صورتحساب (تنها از توکن تأییدشده JWT). */
  @Column({ type: 'uuid', name: 'tenant_id' })
  tenantId: string;

  /** شناسه شعبه صادرکننده صورتحساب (Task T122). */
  @Column({ type: 'uuid', name: 'branch_id', nullable: true })
  branchId?: string | null;

  @Column({ type: 'varchar', length: 64 })
  taxInvoiceNumber: string;

  /** پیوند اختیاری به سرنخ/مشتری CRM (`crm_leads.id`) در همان مستأجر. */
  @Index()
  @Column({ type: 'int', name: 'customer_id', nullable: true })
  customerId: number | null;

  /** پیوند اختیاری به کاربر/مسئول فروش در همان مستأجر (#440). */
  @Index()
  @Column({ type: 'uuid', name: 'salesperson_id', nullable: true })
  salespersonId?: string | null;

  @Column({ type: 'jsonb' })
  sellerInfo: InvoicePartyInfo;

  @Column({ type: 'jsonb' })
  buyerInfo: InvoicePartyInfo;

  @Column({ type: 'jsonb' })
  items: InvoiceItem[];

  /** ارز اصلی صورتحساب (IRR, IRT, USD, EUR, AED, …). */
  @Index()
  @Column({ type: 'varchar', length: 8, default: 'IRR' })
  currency: Currency;

  /**
   * حوزه قضایی/مالیاتی صورتحساب.
   * - IR: داخلی (نمایش جلالی/ریالی و VAT پیش‌فرض ۱۰٪).
   * - INTL: بین‌المللی (ارز خودِ صورتحساب و VAT پیش‌فرض صفر).
   */
  @Column({
    type: 'varchar',
    length: 8,
    default: InvoiceJurisdiction.IR,
  })
  jurisdiction: InvoiceJurisdiction;

  /** نرخ تبدیل ارز اصلی به ارز پایه (واحد ارز پایه به‌ازای ۱ واحد ارز فاکتور). */
  @Column({ type: 'numeric', precision: 18, scale: 8, default: '1', transformer: numericTransformer })
  exchangeRate: string | number;

  /** نرخ تبدیل ارز فاکتور به ریال (هسته حسابداری چندارزی). */
  @Column({ type: 'numeric', precision: 24, scale: 6, name: 'fx_rate', default: '1', transformer: numericTransformer })
  fxRate: string | number;

  /** مبلغ فاکتور به ارز مبدأ (اختیاری) — ردیابی اسناد چندارزی. */
  @Column({
    type: 'numeric',
    precision: 24,
    scale: 6,
    name: 'amount_fx',
    nullable: true,
    transformer: nullableNumericTransformer,
  })
  amountFx: string | number | null;

  /** ارز پایه مورد استفاده در تجمیع گزارش‌های بین‌المللی (USD). */
  @Column({ type: 'varchar', length: 3, default: 'USD' })
  baseCurrency: Currency;

  @Column({ type: 'numeric', precision: 20, scale: 4, transformer: numericTransformer })
  totalAmount: string | number;

  @Column({ type: 'numeric', precision: 20, scale: 4, transformer: numericTransformer })
  totalDiscount: string | number;

  @Column({ type: 'numeric', precision: 20, scale: 4, transformer: numericTransformer })
  totalTax: string | number;

  @Column({ type: 'numeric', precision: 20, scale: 4, transformer: numericTransformer })
  finalPayable: string | number;

  /** جمع ناخالص معادل ارز پایه. */
  @Column({ type: 'numeric', precision: 20, scale: 4, default: '0', transformer: numericTransformer })
  baseTotalAmount: string | number;

  /** جمع مالیات معادل ارز پایه. */
  @Column({ type: 'numeric', precision: 20, scale: 4, default: '0', transformer: numericTransformer })
  baseTotalTax: string | number;

  /** مبلغ نهایی قابل پرداخت معادل ارز پایه. */
  @Column({ type: 'numeric', precision: 20, scale: 4, default: '0', transformer: numericTransformer })
  baseFinalPayable: string | number;

  @Index()
  @Column({ type: 'enum', enum: InvoiceStatus, default: InvoiceStatus.DRAFT })
  status: InvoiceStatus;

  /** زمان صدور رسمی صورتحساب (اولین گذر از DRAFT به ISSUED/PAID). */
  @Column({ type: 'timestamp', name: 'issued_at', nullable: true })
  issuedAt: Date | null;

  /** زمان تسویه کامل صورتحساب. */
  @Column({ type: 'timestamp', name: 'paid_at', nullable: true })
  paidAt: Date | null;

  /**
   * شناسه سند حسابداری صدور (debit AR / credit Sales + VAT).
   * مقدارِ غیرتهی به‌عنوان نشانگر «قبلاً ثبت شده» برای ایدمپوتنسی استفاده می‌شود.
   */
  @Column({ type: 'int', name: 'journal_entry_id', nullable: true })
  journalEntryId: number | null;

  /** شناسه سند حسابداری تسویه (debit Cash/Bank / credit AR). */
  @Column({ type: 'int', name: 'paid_journal_entry_id', nullable: true })
  paidJournalEntryId: number | null;

  /** شناسه سند حسابداری ابطال (برگشت سند صدور). */
  @Column({ type: 'int', name: 'reversal_journal_entry_id', nullable: true })
  reversalJournalEntryId: number | null;

  /** آخرین خطای ثبت خودکار رویدادها؛ در صورت موفقیت پاک می‌شود. */
  @Column({ type: 'text', name: 'posting_error', nullable: true })
  postingError: string | null;

  /** SALE (ما صادر می‌کنیم) یا PURCHASE (تأمین‌کننده برای ما صادر کرده). */
  @Column({ type: 'varchar', length: 8, default: InvoiceDirection.SALE })
  direction: InvoiceDirection;

  /** نوع صورتحساب الکترونیکی (۱ با مشخصات خریدار، ۲ بدون، ۳ فروشگاهی). */
  @Column({ type: 'smallint', name: 'einvoice_type', default: 1 })
  einvoiceType: EInvoiceType;

  /** موضوع صورتحساب (۱ اصلی، ۲ اصلاحی، ۳ ابطالی، ۴ برگشتی). */
  @Column({ type: 'smallint', default: 1 })
  subject: InvoiceSubject;

  /** صورتحساب مرجع برای اصلاحی/ابطالی/برگشتی (همان مستأجر). */
  @Column({ type: 'uuid', name: 'related_invoice_id', nullable: true })
  relatedInvoiceId: string | null;

  /** انباری که با ثبت صورتحساب، کالا از آن خارج یا به آن وارد می‌شود. */
  @Column({ type: 'int', name: 'warehouse_id', nullable: true })
  warehouseId: number | null;

  /** آنچه ثبت خودکار انجام داده (بهای تمام‌شده FIFO) تا ابطال/برگشت دقیقاً همان را برگرداند. */
  @Column({ type: 'jsonb', name: 'posting_meta', nullable: true })
  postingMeta: InvoicePostingMeta | null;

  /** Client-supplied key of a POS sale: a retry with the same key returns this invoice. */
  @Column({ type: 'varchar', length: 80, name: 'idempotency_key', nullable: true })
  idempotencyKey: string | null;

  /** Hash of the request that created it; the same key with a different request is refused. */
  @Column({ type: 'varchar', length: 64, name: 'request_hash', nullable: true })
  requestHash: string | null;

  /** How a POS sale was paid; posting books each method to its own account. */
  @Column({ type: 'jsonb', nullable: true })
  payments: Array<{ method: string; amount: number }> | null;

  @CreateDateColumn()
  createdAt: Date;
}
