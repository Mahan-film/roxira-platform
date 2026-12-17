import type { AccessActionKey, AccessModuleKey } from "../types/access";

export interface MenuLeaf {
  href: string;
  label: string;
  icon: string;
  module?: AccessModuleKey;
  keywords?: string[];
}

export interface MenuGroup {
  id: string;
  label: string;
  icon: string;
  items: MenuLeaf[];
}

/**
 * Seven-hub architecture (WAVE 14 / R1 Product UX Reset):
 * 1. خانه (Home)
 * 2. فروش (Sales)
 * 3. خرید و انبار (Purchases & Stock)
 * 4. پول (Money - /app/money)
 * 5. کارکنان (People)
 * 6. حسابداری و مالیات (Accounting & Tax)
 * 7. گزارش‌ها (Reports)
 *
 * Footer: تنظیمات (Settings - /app/settings)
 */
/** The finance assistant (typed or spoken CEO questions) lives under accounting. */
export const FINANCE_ASSISTANT_HREF = "/app/accounting/assistant";

export const MENU_GROUPS: MenuGroup[] = [
  {
    id: "home",
    label: "خانه",
    icon: "Home",
    items: [
      { href: "/app", label: "پیشخوان", icon: "LayoutDashboard" },
      {
        href: "/app/onboarding",
        label: "راه‌اندازی شرکت",
        icon: "ClipboardList",
        module: "members",
        keywords: ["onboarding", "setup", "wizard", "شروع", "راه‌اندازی", "سال مالی", "سرفصل"],
      },
      {
        href: "/app/assistant",
        label: "دستیار هوشمند",
        icon: "MessageSquareText",
        module: "assistant",
        keywords: ["ai", "دستیار", "chat", "هوش مصنوعی"],
      },
    ],
  },
  {
    id: "sales",
    label: "فروش",
    icon: "ShoppingCart",
    items: [
      {
        href: "/app/sales",
        label: "چرخه فروش و سفارشات",
        icon: "ClipboardList",
        module: "invoicing",
        keywords: ["sales", "order", "quotation", "سفارش", "پیش‌فاکتور", "حواله", "فروش", "سطح قیمت"],
      },
      {
        href: "/app/sales/returns",
        label: "برگشت از فروش",
        icon: "RotateCcw",
        module: "invoicing",
        keywords: ["sales return", "برگشت", "مرجوعی", "برگشت کالا", "حواله تحویل"],
      },
      {
        href: "/app/invoicing",
        label: "صورتحساب‌ها",
        icon: "ReceiptText",
        module: "invoicing",
        keywords: ["invoice", "فاکتور", "پیش‌فاکتور", "quotes", "مرجوعی", "returns", "صورتحساب"],
      },
      {
        href: "/app/invoicing/pos",
        label: "پایانه فروش",
        icon: "ShoppingCart",
        module: "invoicing",
        keywords: ["pos", "صندوق", "فروش سریع", "آفلاین"],
      },
      {
        href: "/app/invoicing/pos/day-end",
        label: "پایان روز صندوق",
        icon: "Calculator",
        module: "invoicing",
        keywords: ["پایان روز", "صندوق", "گزارش روزانه", "pos", "day-end"],
      },
      {
        href: "/app/crm",
        label: "مشتریان و سرنخ‌ها",
        icon: "Contact",
        module: "crm",
        keywords: ["customer", "lead", "مشتری", "سرنخ", "crm"],
      },
    ],
  },
  {
    id: "purchase-stock",
    label: "خرید و انبار",
    icon: "Boxes",
    items: [
      {
        href: "/app/inventory",
        label: "کالا و انبارداری",
        icon: "Warehouse",
        module: "inventory",
        keywords: ["stock", "warehouse", "کالا", "انبار", "موجودی", "رسید", "خرید", "هزینه"],
      },
      {
        href: "/app/inventory/openings",
        label: "موجودی اول دوره",
        icon: "Boxes",
        module: "inventory",
        keywords: ["opening stock", "موجودی اول دوره", "موجودی افتتاحیه", "انبارگردانی", "شروع انبار"],
      },
      {
        href: "/app/inventory/production",
        label: "فرمول ساخت و تولید",
        icon: "Factory",
        module: "inventory",
        keywords: ["bom", "production", "تولید", "فرمول ساخت", "ضایعات"],
      },
      {
        href: "/app/inventory/reports",
        label: "گزارش‌های انبار و کاردکس",
        icon: "Boxes",
        module: "inventory",
        keywords: ["کاردکس", "گزارش انبار", "موجودی کالا", "نقطه سفارش", "کسری"],
      },
      {
        href: "/app/purchasing",
        label: "چرخه خرید",
        icon: "ShoppingBag",
        module: "inventory",
        keywords: ["purchasing", "سفارش خرید", "خرید", "رسید کالا", "فاکتور خرید", "سربار"],
      },
    ],
  },
  {
    id: "money",
    label: "پول",
    icon: "Landmark",
    items: [
      {
        href: "/app/money",
        label: "مدیریت وجوه و خزانه‌داری",
        icon: "Landmark",
        module: "banking",
        keywords: ["money", "بانک", "چک", "صندوق", "تنخواه", "خسارت", "پول", "خزانه‌داری"],
      },
      {
        href: "/app/damages",
        label: "خسارت تاخیر تادیه",
        icon: "Scale",
        module: "banking",
        keywords: ["خسارت", "تاخیر تادیه", "شاخص بانک مرکزی", "ماده ۵۲۲"],
      },
      {
        href: "/app/treasury",
        label: "تسویه فاکتورها و صورت‌حساب بانکی",
        icon: "Banknote",
        module: "banking",
        keywords: ["treasury", "تسویه", "خزانه‌داری", "صورت‌حساب بانکی", "پیامک بانک", "پرداخت فاکتور"],
      },
    ],
  },
  {
    id: "people",
    label: "کارکنان",
    icon: "UsersRound",
    items: [
      {
        href: "/app/hr",
        label: "پرسنل و احکام",
        icon: "UsersRound",
        module: "hr",
        keywords: ["پرسنل", "کارمند", "استخدام", "قرارداد", "احکام", "مرخصی"],
      },
      {
        href: "/app/hr/attendance",
        label: "کارکرد و تردد",
        icon: "CalendarCheck",
        module: "hr",
        keywords: ["کارکرد", "تردد", "حضور و غیاب", "ساعت کار", "شیفت"],
      },
      {
        href: "/app/hr/payroll",
        label: "حقوق ماهانه",
        icon: "Calculator",
        module: "hr",
        keywords: ["حقوق", "دستمزد", "فیش", "payroll"],
      },
      {
        href: "/app/hr/statutory",
        label: "بیمه و مالیات حقوق",
        icon: "ClipboardList",
        module: "hr",
        keywords: ["بیمه", "مالیات حقوق", "تامین اجتماعی"],
      },
    ],
  },
  {
    id: "accounting-tax",
    label: "حسابداری و مالیات",
    icon: "BookOpenCheck",
    items: [
      {
        href: FINANCE_ASSISTANT_HREF,
        label: "دستیار مالی",
        icon: "MessageSquareText",
        module: "accounting",
        keywords: ["finance assistant", "ai", "دستیار", "دستیار مالی", "سود", "نرخ دلار", "بدهکاران", "voice", "صوتی"],
      },
      {
        href: "/app/accounting/vouchers",
        label: "اسناد حسابداری",
        icon: "ReceiptText",
        module: "accounting",
        keywords: ["voucher", "journal", "سند", "دفتر روزنامه"],
      },
      {
        href: "/app/accounting/chart",
        label: "درخت حساب‌ها",
        icon: "BookOpenCheck",
        module: "accounting",
        keywords: ["chart", "ledger", "tree", "سرفصل", "کدینگ", "تراز"],
      },
      {
        href: "/app/accounting/fiscal-years",
        label: "سال‌های مالی",
        icon: "Calendar",
        module: "accounting",
        keywords: ["fiscal", "year", "سال مالی", "دوره مالی", "بستن حساب"],
      },
      {
        href: "/app/accounting/fx-revaluation",
        label: "تسعیر ارز پایان دوره",
        icon: "Banknote",
        module: "accounting",
        keywords: ["fx", "revaluation", "تسعیر ارز", "حساب ارزی", "سود و زیان ارزی", "مابه‌التفاوت ارز"],
      },
      {
        href: "/app/accounting/period-locks",
        label: "قفل دوره‌های مالی",
        icon: "Lock",
        module: "accounting",
        keywords: ["period lock", "قفل دوره", "قفل بازه", "بازگشایی", "بستن دوره"],
      },
      {
        href: "/app/parties",
        label: "دفتر طرف‌حساب‌ها",
        icon: "Users",
        module: "accounting",
        keywords: ["parties", "طرف حساب", "مشتری", "تأمین‌کننده", "تامین کننده", "شناسه ملی", "کد اقتصادی"],
      },
      {
        href: "/app/approvals",
        label: "تأییدهای چندمرحله‌ای",
        icon: "ListChecks",
        module: "members",
        keywords: ["approval", "تأیید", "تایید", "سقف مبلغ", "تفویض", "مراحل تأیید"],
      },
      {
        href: "/app/accounting/recurring-vouchers",
        label: "اسناد مکرر",
        icon: "RotateCcw",
        module: "accounting",
        keywords: ["recurring", "اسناد مکرر", "الگوی سند", "خودکار"],
      },
      {
        href: "/app/accounting/fixed-assets",
        label: "اموال و دارایی‌های ثابت",
        icon: "Building",
        module: "accounting",
        keywords: ["assets", "اموال", "دارایی", "استهلاک", "پلاک"],
      },
      {
        href: "/app/accounting/dimensions",
        label: "تفصیلی شناور و مراکز",
        icon: "Layers",
        module: "accounting",
        keywords: ["dimension", "مرکز هزینه", "پروژه", "تفصیلی شناور"],
      },
      {
        href: "/app/accounting/review",
        label: "مرور حساب‌ها",
        icon: "ListTree",
        module: "accounting",
        keywords: ["مرور حساب", "تراز آزمایشی", "کل", "معین", "تفصیلی", "گردش"],
      },
      {
        href: "/app/contracting",
        label: "پروژه‌ها و قراردادها",
        icon: "Briefcase",
        module: "accounting",
        keywords: ["contract", "پیمانکاری", "قرارداد", "پروژه"],
      },
      {
        href: "/app/tax",
        label: "مالیات و مودیان",
        icon: "Landmark",
        module: "tax",
        keywords: ["سامانه مودیان", "مالیات", "ارزش افزوده", "صورتحساب الکترونیکی"],
      },
      {
        href: "/app/tax/previews",
        label: "پیش‌نمایش‌های مالیاتی",
        icon: "Calculator",
        module: "tax",
        keywords: ["پیش‌نمایش مالیات", "مالیات شرکت‌ها", "مشاغل", "اجاره", "تکلیفی پزشکان", "محاسبه مالیات"],
      },
      {
        href: "/app/tax/electronic-books",
        label: "دفاتر تجاری الکترونیکی",
        icon: "FileSpreadsheet",
        module: "tax",
        keywords: ["دفاتر الکترونیک", "دفتر کل", "دفتر روزنامه", "سامانه ثبت دفاتر"],
      },
      {
        href: "/app/tax/kartable",
        label: "مغایرت کارپوشه مودیان",
        icon: "FileCheck",
        module: "tax",
        keywords: ["کارپوشه", "مغایرت", "مودیان", "سامانه مودیان"],
      },
    ],
  },
  {
    id: "reports",
    label: "گزارش‌ها",
    icon: "ChartColumn",
    items: [
      {
        href: "/app/reports",
        label: "مرکز گزارش‌ها",
        icon: "ChartColumn",
        module: "accounting",
        keywords: [
          "reports",
          "صورت‌های مالی",
          "ترازنامه",
          "سود و زیان",
          "دفاتر",
          "تلفیقی",
          "مراکز هزینه",
          "بودجه",
          "پژوهش حقوقی",
        ],
      },
      {
        href: "/app/reports/sales",
        label: "گزارش فروش",
        icon: "ChartColumn",
        module: "invoicing",
        keywords: ["فروش", "گزارش فروش", "مشتری", "فروشنده", "کالا"],
      },
      {
        href: "/app/reports/gross-profit",
        label: "سود ناخالص",
        icon: "TrendingUp",
        module: "invoicing",
        keywords: ["سود ناخالص", "حاشیه سود", "بهای تمام شده", "gross profit", "cogs"],
      },
      {
        href: "/app/reports/purchases",
        label: "گزارش خرید",
        icon: "ShoppingCart",
        module: "invoicing",
        keywords: ["خرید", "تأمین‌کننده", "گزارش خرید", "purchases"],
      },
      {
        href: "/app/reports/cheques",
        label: "گزارش چک‌ها",
        icon: "Banknote",
        module: "cheques",
        keywords: ["چک", "پرتفوی چک", "چک برگشتی", "سررسید چک", "بانک"],
      },
      {
        href: "/app/reports/party-statement",
        label: "صورت‌حساب طرف حساب",
        icon: "Users",
        module: "accounting",
        keywords: ["صورت‌حساب", "طرف حساب", "بدهکار", "بستانکار", "party statement", "ageing"],
      },
      {
        href: "/app/accounting/report-builder",
        label: "گزارش‌ساز",
        icon: "FileSpreadsheet",
        module: "accounting",
        keywords: ["builder", "custom report", "گزارش سفارشی", "گزارش‌ساز"],
      },
    ],
  },
];

/** Pinned settings hub in the shell footer. */
export const SETTINGS_ITEM: MenuLeaf = {
  href: "/app/settings",
  label: "تنظیمات",
  icon: "Settings",
  keywords: ["تنظیمات", "اعضا", "نقش‌ها", "امنیت", "settings", "ماژول‌ها", "ورود اطلاعات"],
};

export const OPERATOR_ITEMS: MenuLeaf[] = [
  { href: "/app/admin/entitlements", label: "ماژول‌های مشتریان", icon: "KeyRound" },
];

export interface QuickCreate {
  id: string;
  label: string;
  href: string;
  module: AccessModuleKey;
  action: AccessActionKey;
  keywords: string[];
  icon: string;
}

export const QUICK_CREATE: QuickCreate[] = [
  {
    id: "new-invoice",
    label: "صورتحساب جدید",
    href: "/app/invoicing?new=1",
    module: "invoicing",
    action: "create",
    keywords: ["فاکتور جدید", "صدور", "new bill", "invoice"],
    icon: "Plus",
  },
  {
    id: "new-voucher",
    label: "سند حسابداری جدید",
    href: "/app/accounting/vouchers?new=1",
    module: "accounting",
    action: "create",
    keywords: ["سند جدید", "ثبت سند", "voucher", "journal"],
    icon: "ReceiptText",
  },
  {
    id: "new-lead",
    label: "سرنخ جدید",
    href: "/app/crm?new=1",
    module: "crm",
    action: "create",
    keywords: ["مشتری جدید", "سرنخ", "new customer", "crm", "lead"],
    icon: "UserPlus",
  },
  {
    id: "new-employee",
    label: "کارمند جدید",
    href: "/app/hr?new=1",
    module: "hr",
    action: "create",
    keywords: ["پرسنل جدید", "استخدام", "new staff", "hr", "employee"],
    icon: "UserPlus",
  },
  {
    id: "import-file",
    label: "ورود از اکسل",
    href: "/app/import",
    module: "data_import",
    action: "create",
    keywords: ["اکسل", "csv", "pdf", "عکس", "excel", "upload", "file"],
    icon: "FileUp",
  },
];

export function visibleGroups(
  can: (m: AccessModuleKey, a: AccessActionKey) => boolean,
  opts: { assistantEnabled: boolean },
): MenuGroup[] {
  const isVisible = (item: MenuLeaf): boolean => {
    if ((item.href === "/app/assistant" || item.href === FINANCE_ASSISTANT_HREF) && !opts.assistantEnabled) return false;
    // The endpoints need assistant:read on top of the accounting read the entry is listed under.
    if (item.href === FINANCE_ASSISTANT_HREF && !can("assistant", "read")) return false;
    if (item.href === "/app") return true;
    if (!item.module) return true;
    return can(item.module, "read");
  };
  return MENU_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter(isVisible),
  })).filter((group) => group.items.length > 0);
}

export function activeHref(pathname: string, hrefs: string[]): string | null {
  let best: string | null = null;
  for (const href of hrefs) {
    const matches =
      href === "/app" ? pathname === "/app" : pathname === href || pathname.startsWith(href + "/");
    if (matches && (best === null || href.length > best.length)) best = href;
  }
  return best;
}
