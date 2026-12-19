import type { Metadata, MetadataRoute } from "next";

export type BrandHostKind = "ghazi" | "roxira-en" | "roxira-fa";

const GHAZI_HOSTS = new Set(["ghazihoushmand.ir", "www.ghazihoushmand.ir"]);

export function normalizeHost(rawHost: string): string {
  return rawHost.split(",")[0].split(":")[0].trim().toLowerCase();
}

export function resolveBrandHost(rawHost: string): BrandHostKind {
  const h = normalizeHost(rawHost);
  if (
    GHAZI_HOSTS.has(h) ||
    h.includes("ghazihoushmand") ||
    h.includes("smartjudge") ||
    h.startsWith("ghazi")
  ) {
    return "ghazi";
  }
  if (h.includes("roxira.net")) {
    return "roxira-en";
  }
  return "roxira-fa";
}

export function buildManifestForHost(rawHost: string): MetadataRoute.Manifest {
  const kind = resolveBrandHost(rawHost);

  if (kind === "ghazi") {
    return {
      name: "قاضی هوشمند",
      short_name: "قاضی هوشمند",
      description:
        "دستیار تخصصی حقوقی و قضایی مبتنی بر هوش مصنوعی؛ تحلیل دعاوی، استخراج ادله اثبات دعوا و تنظیم لوایح قضایی.",
      dir: "rtl",
      lang: "fa",
      start_url: "/chat?source=pwa",
      scope: "/",
      display: "standalone",
      orientation: "portrait",
      theme_color: "#1e3a8a",
      background_color: "#020617",
      icons: [
        {
          src: "/icons/ghazi-192.png",
          sizes: "192x192",
          type: "image/png",
          purpose: "any",
        },
        {
          src: "/icons/ghazi-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "any",
        },
        {
          src: "/icons/ghazi-maskable-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ],
    };
  }

  if (kind === "roxira-en") {
    return {
      name: "Roxira",
      short_name: "Roxira",
      description:
        "Modular business software: accounting, invoicing and tax, inventory, HR and CRM.",
      dir: "ltr",
      lang: "en",
      start_url: "/en/app?source=pwa",
      scope: "/",
      display: "standalone",
      orientation: "portrait",
      theme_color: "#4f46e5",
      background_color: "#0f172a",
      icons: [
        {
          src: "/icons/roxira-192.png",
          sizes: "192x192",
          type: "image/png",
          purpose: "any",
        },
        {
          src: "/icons/roxira-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "any",
        },
        {
          src: "/icons/roxira-maskable-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ],
    };
  }

  return {
    name: "روکسیرا",
    short_name: "روکسیرا",
    description:
      "نرم‌افزار ماژولار مدیریت کسب‌وکار؛ حسابداری، صورتحساب و مالیات، انبار، منابع انسانی و CRM.",
    dir: "rtl",
    lang: "fa",
    start_url: "/app?source=pwa",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    theme_color: "#4f46e5",
    background_color: "#0f172a",
    icons: [
      {
        src: "/icons/roxira-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/roxira-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/roxira-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}

export function buildHostMetadata(rawHost: string): Metadata {
  const kind = resolveBrandHost(rawHost);

  if (kind === "ghazi") {
    const title = "قاضی هوشمند | دستیار تخصصی حقوقی و قضایی مبتنی بر هوش مصنوعی";
    const description =
      "سامانه هوشمند تحلیل دعاوی، استخراج ادله اثبات دعوا، تنظیم لایحه اعاده دادرسی و استعلام آرای وحدت رویه دیوان عالی کشور.";
    return {
      title,
      description,
      alternates: { canonical: "https://ghazihoushmand.ir/" },
      appleWebApp: {
        capable: true,
        title: "قاضی هوشمند",
        statusBarStyle: "default",
      },
      icons: {
        icon: [
          { url: "/icons/ghazi-192.png", sizes: "192x192", type: "image/png" },
          { url: "/icons/ghazi-512.png", sizes: "512x512", type: "image/png" },
        ],
        apple: [{ url: "/icons/ghazi-180.png", sizes: "180x180", type: "image/png" }],
      },
      openGraph: {
        title,
        description,
        url: "https://ghazihoushmand.ir/",
        siteName: "قاضی هوشمند",
        locale: "fa_IR",
        type: "website",
        images: [{ url: "https://ghazihoushmand.ir/icons/ghazi-512.png", width: 512, height: 512, alt: "قاضی هوشمند" }],
      },
    };
  }

  if (kind === "roxira-en") {
    const title = "Roxira International B2B Hub";
    const description =
      "Modular business software: accounting, invoicing and tax, inventory, HR and CRM. Each module is bought separately.";
    return {
      title,
      description,
      alternates: {
        canonical: "https://roxira.net",
        languages: {
          en: "https://roxira.net/en",
          fa: "https://roxira.ir/",
          "fa-IR": "https://roxira.ir/",
          "x-default": "https://roxira.net/en",
        },
      },
      appleWebApp: {
        capable: true,
        title: "Roxira",
        statusBarStyle: "default",
      },
      icons: {
        icon: [
          { url: "/icons/roxira-192.png", sizes: "192x192", type: "image/png" },
          { url: "/icons/roxira-512.png", sizes: "512x512", type: "image/png" },
        ],
        apple: [{ url: "/icons/roxira-180.png", sizes: "180x180", type: "image/png" }],
      },
      openGraph: {
        title,
        description,
        url: "https://roxira.net/en",
        siteName: "Roxira",
        locale: "en_US",
        type: "website",
        images: [{ url: "https://roxira.net/icons/roxira-512.png", width: 512, height: 512, alt: "Roxira" }],
      },
    };
  }

  const title = "روکسیرا | نرم‌افزار ماژولار مدیریت کسب‌وکار";
  const description =
    "حسابداری، صورتحساب و مالیات، انبار، منابع انسانی و CRM در یک مجموعه یکپارچه. پورتال سازمانی روکسیرا.";
  return {
    title,
    description,
    appleWebApp: {
      capable: true,
      title: "روکسیرا",
      statusBarStyle: "default",
    },
    icons: {
      icon: [
        { url: "/icons/roxira-192.png", sizes: "192x192", type: "image/png" },
        { url: "/icons/roxira-512.png", sizes: "512x512", type: "image/png" },
      ],
      apple: [{ url: "/icons/roxira-180.png", sizes: "180x180", type: "image/png" }],
    },
    openGraph: {
      title,
      description,
      url: "https://roxira.ir/",
      siteName: "روکسیرا",
      locale: "fa_IR",
      type: "website",
      images: [{ url: "https://roxira.ir/icons/roxira-512.png", width: 512, height: 512, alt: "روکسیرا" }],
    },
  };
}
