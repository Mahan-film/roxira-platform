import { NextResponse, type NextRequest } from "next/server.js";

/**
 * تفکیک دامنه‌ای لایه UI/UX:
 *
 *   • ghazihoushmand.ir  → سامانه قاضی هوشمند (صفحه فرود عمومی در ریشه)
 *   • roxira.ir          → پورتال خدمات سازمانی روکسیرا (فارسی، RTL)
 *   • roxira.net         → Roxira International B2B Hub (انگلیسی، LTR)
 *
 * یک اپلیکیشن Next.js مشترک، بر اساس Hostname سه تجربه کاملاً مجزا ارائه
 * می‌دهد؛ ریشه دامنه قاضی به `/home-ghazi` (و `/judge` به `/chat`) و ریشه
 * دامنه بین‌المللی به `/en` بازنویسی (rewrite) می‌شود و مسیرهای اختصاصی هر
 * دامنه از دامنه مقابل به مقصد صحیح هدایت می‌گردند.
 */

const GHAZI_HOSTS = ["ghazihoushmand.ir", "www.ghazihoushmand.ir"];
const ROXIRA_IR_HOSTS = ["roxira.ir", "www.roxira.ir"];
const ROXIRA_NET_HOSTS = ["roxira.net", "www.roxira.net"];

/** دامنه‌های سازمانی که فقط روی roxira.ir معنا دارند. */
const ROXIRA_ONLY_PATHS = [
  "/invoicing",
  "/damages",
  "/accounting",
  "/inventory",
  "/crm",
  "/team",
  "/docs",
  "/hr",
  "/radar",
  "/admin",
  "/app",
  "/login",
  "/signup",
];

/** مسیرهای «قاضی هوشمند» که روی دامنه‌های روکسیرا سرو نمی‌شوند (نشت برند). */
const GHAZI_ONLY_PATHS = [
  "/home-ghazi",
  "/about",
  "/services",
  "/technology",
  "/laws",
  "/regulations",
  "/guides",
  "/precedents",
  "/coverage",
  "/lawyers",
  "/support",
];

function hasPrefix(pathname: string, base: string): boolean {
  return pathname === base || pathname.startsWith(base + "/");
}

type ServiceDomain = "ghazi" | "roxira_ir" | "roxira_net";

function normalizeHost(host: string): string {
  return host.split(":")[0].trim().toLowerCase();
}

function resolveDomain(host: string): ServiceDomain {
  const h = normalizeHost(host);
  if (GHAZI_HOSTS.includes(h)) return "ghazi";
  if (ROXIRA_NET_HOSTS.includes(h)) return "roxira_net";
  if (ROXIRA_IR_HOSTS.includes(h)) return "roxira_ir";
  // IP/میزبان ناشناخته → پورتال فارسی سازمانی
  if (h.includes("ghazihoushmand") || h.includes("smartjudge") || h.startsWith("ghazi")) {
    return "ghazi";
  }
  if (h.includes("roxira.net")) return "roxira_net";
  return "roxira_ir";
}

function redirectGhazi(): NextResponse {
  return NextResponse.redirect(new URL("https://ghazihoushmand.ir/"));
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const domain = resolveDomain(request.headers.get("host") ?? "");

  if (domain === "ghazi") {
    // مسیرهای پورتال سازمانی در دامنه قاضی معنا ندارند؛ به همان مسیر روی
    // roxira.ir هدایت می‌شویم (نه صرفاً ریشه) تا کاربر روی صفحه درخواستی
    // فرود بیاید، نه صفحه اصلی یک سایت دیگر.
    if (ROXIRA_ONLY_PATHS.some((path) => hasPrefix(pathname, path))) {
      return NextResponse.redirect(new URL(pathname + request.nextUrl.search, "https://roxira.ir"));
    }
    // پورتال انگلیسی روکسیرا روی دامنه قاضی معنا ندارد
    if (hasPrefix(pathname, "/en")) {
      return NextResponse.redirect(new URL("https://roxira.net/en"));
    }
    // /contact روی دامنه قاضی = کارت پشتیبانی قاضی هوشمند (فرم فروش فقط روی roxira.ir)
    if (pathname === "/contact") {
      const url = request.nextUrl.clone();
      url.pathname = "/support";
      return NextResponse.rewrite(url);
    }
    // ریشه دامنه قاضی = صفحه فرود عمومی (Landing) و /judge = رابط چت حقوقی
    if (pathname === "/") {
      const url = request.nextUrl.clone();
      url.pathname = "/home-ghazi";
      return NextResponse.rewrite(url);
    }
    // نسخه متعارف صفحه فرود فقط ریشه دامنه است (جلوگیری از محتوای تکراری)
    if (pathname === "/home-ghazi") {
      return NextResponse.redirect(new URL("/", request.nextUrl));
    }
    if (pathname === "/judge") {
      const url = request.nextUrl.clone();
      url.pathname = "/chat";
      return NextResponse.rewrite(url);
    }
    return NextResponse.next();
  }

  // قاضی هوشمند فقط روی دامنه اختصاصی خودش سرو می‌شود
  if (pathname === "/chat" || pathname === "/judge" || pathname === "/guide" || pathname === "/draft-ruling" || pathname === "/draft-indictment") {
    return redirectGhazi();
  }

  if (GHAZI_ONLY_PATHS.some((path) => hasPrefix(pathname, path))) {
    return NextResponse.redirect(new URL(pathname + request.nextUrl.search, "https://ghazihoushmand.ir"));
  }

  // Legal research is a Smart Judge product, not part of the Roxira business suite.
  if (hasPrefix(pathname, "/en/malaysia-lawyers")) {
    return NextResponse.redirect(new URL("/en", request.nextUrl));
  }

  if (domain === "roxira_net") {
    // /admin must stay a plain 404 on every domain (deploy smoke test), never a redirect.
    if (hasPrefix(pathname, "/admin")) {
      return NextResponse.next();
    }
    // Unified /app/* dual-domain shell: preserve 308 compatibility for legacy /en/app/* bookmarks.
    if (hasPrefix(pathname, "/en/app")) {
      const targetPath = pathname.replace(/^\/en/, "") || "/app";
      return NextResponse.redirect(new URL(targetPath + request.nextUrl.search, request.nextUrl), 308);
    }
    // Serve /app/* directly on roxira.net (RootLayout sets lang="en" dir="ltr").
    if (hasPrefix(pathname, "/app")) {
      return NextResponse.next();
    }
    // مسیرهای داخلی سازمانی در پورتال بین‌المللی به ریشه بازگردانده می‌شوند تا هیچ نشت دامنه‌ای به دامنه .ir رخ ندهد
    if (ROXIRA_ONLY_PATHS.some((path) => hasPrefix(pathname, path))) {
      return NextResponse.redirect(new URL("/", request.nextUrl));
    }
    // ریشه دامنه بین‌المللی = پورتال انگلیسی B2B
    if (pathname === "/") {
      const url = request.nextUrl.clone();
      url.pathname = "/en";
      return NextResponse.rewrite(url);
    }
    return NextResponse.next();
  }

  // هدایت مسیرهای قدیمی پیش از اپ‌شل به مسیرهای مدرن /app/... (WAVE 13 / T106)
  if (hasPrefix(pathname, "/crm/import")) {
    const url = request.nextUrl.clone();
    url.pathname = pathname.replace(/^\/crm\/import/, "/app/import");
    return NextResponse.redirect(url);
  }
  for (const [legacy, target] of Object.entries({
    "/accounting": "/app/accounting",
    "/inventory": "/app/inventory",
    "/crm": "/app/crm",
    "/hr": "/app/hr",
    "/invoicing": "/app/invoicing",
  })) {
    if (hasPrefix(pathname, legacy)) {
      const url = request.nextUrl.clone();
      url.pathname = pathname.replace(new RegExp(`^${legacy}`), target);
      return NextResponse.redirect(url);
    }
  }

  // roxira.ir و IP: پورتال فارسی سازمانی
  return NextResponse.next();
}

export const config = {
  matcher: [
    "/",
    "/en",
    "/home-ghazi",
    "/chat",
    "/guide",
    "/judge",
    "/draft-ruling",
    "/draft-indictment",
    "/damages",
    "/invoicing",
    "/invoicing/:path*",
    "/accounting",
    "/accounting/:path*",
    "/inventory",
    "/inventory/:path*",
    "/crm",
    "/crm/:path*",
    "/team",
    "/about/:path*",
    "/terms",
    "/privacy",
    "/services/:path*",
    "/technology/:path*",
    "/contact/:path*",
    "/docs",
    "/hr",
    "/hr/:path*",
    "/radar/:path*",
    "/admin/:path*",
    "/app",
    "/app/:path*",
    "/login",
    "/signup",
    "/en/:path*",
    "/laws/:path*",
    "/regulations/:path*",
    "/guides/:path*",
    "/precedents/:path*",
    "/coverage/:path*",
    "/lawyers/:path*",
    "/support/:path*",
  ],
};
