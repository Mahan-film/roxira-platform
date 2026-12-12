import type { Metadata } from "next";
import localFont from "next/font/local";
import Script from "next/script";
import { headers } from "next/headers";
import "./globals.css";
import { AuthProvider } from "@/components/auth/auth-provider";
import { NextIntlClientProvider } from "next-intl";
import { getMessages } from "@/lib/i18n/messages";
import { JsonLd } from "@/components/seo/json-ld";
import { PwaRegister } from "@/components/pwa/pwa-register";
import { ClientErrorReporter } from "@/components/observability/client-error-reporter";
import { buildBrandJsonLd } from "@/lib/seo/laws-schema";
import { umamiScriptConfig } from "@/lib/analytics/umami";
import { buildHostMetadata, resolveBrandHost } from "@/lib/pwa/brand-manifest";

/**
 * فونت فارسی اصلی رابط کاربری (Vazirmatn) — self-host شده (next/font/local) تا
 * بیلد و رندر به دسترسی شبکه‌ای به Google Fonts در زمان اجرا وابسته نباشد،
 * با display: swap تا از فونت سیستم به فونت فارسی بدون مسدود کردن رندر (FOIT)
 * سوییچ شود. فایل وریبل (wght 100..900، ساب‌ست عربی/فارسی) در
 * src/app/fonts/Vazirmatn-Variable.woff2 (SIL OFL) قرار دارد. متغیر CSS در
 * globals.css به‌عنوان --font-sans مصرف می‌شود.
 */
const vazirmatn = localFont({
  src: "./fonts/Vazirmatn-Variable.woff2",
  weight: "100 900",
  variable: "--font-vazirmatn",
  display: "swap",
});

/** تفکیک دامنه‌های سه‌گانه جهت سئو و استخراج متادیتا */
async function getHostInfo(): Promise<{ host: string; isEnglish: boolean; isGhazi: boolean }> {
  const headerList = await headers();
  const host = (headerList.get("x-forwarded-host") ?? headerList.get("host") ?? "").toLowerCase();
  const kind = resolveBrandHost(host);
  return {
    host,
    isEnglish: kind === "roxira-en",
    isGhazi: kind === "ghazi",
  };
}

export async function generateMetadata(): Promise<Metadata> {
  const { host } = await getHostInfo();
  return buildHostMetadata(host);
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const { isEnglish, isGhazi } = await getHostInfo();
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const locale = isEnglish ? "en" : "fa";
  const messages = getMessages(locale);
  // Umami tracker only when a website id is configured for this host (see lib/analytics/umami.ts).
  const umami = umamiScriptConfig(isGhazi);

  return (
    <html
      lang={isEnglish ? "en" : "fa"}
      dir={isEnglish ? "ltr" : "rtl"}
      className={`h-full antialiased ${vazirmatn.variable}`}
    >
      <body className="min-h-full flex flex-col font-sans">
        {isGhazi ? <JsonLd id="ghazi-brand-jsonld" data={buildBrandJsonLd()} nonce={nonce} /> : null}
        <PwaRegister />
        <ClientErrorReporter />
        {umami ? (
          <Script
            src={umami.src}
            data-website-id={umami.websiteId}
            data-host-url={umami.hostUrl}
            nonce={nonce}
            strategy="afterInteractive"
          />
        ) : null}
        <AuthProvider>
          <NextIntlClientProvider locale={locale} messages={messages}>
            {children}
          </NextIntlClientProvider>
        </AuthProvider>
      </body>
    </html>
  );
}
