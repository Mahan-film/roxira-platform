import type { Metadata } from "next";
import type { ReactNode } from "react";

const EN_TITLE = "Roxira International B2B Hub";
const EN_DESCRIPTION =
  "Modular business software: accounting, invoicing and tax, inventory, HR and CRM. Each module is bought separately.";

export const metadata: Metadata = {
  title: EN_TITLE,
  description: EN_DESCRIPTION,
  alternates: {
    canonical: "https://roxira.net",
    languages: {
      en: "https://roxira.net/en",
      fa: "https://roxira.ir/",
      "fa-IR": "https://roxira.ir/",
      "x-default": "https://roxira.net/en",
    },
  },
  openGraph: {
    title: EN_TITLE,
    description: EN_DESCRIPTION,
    url: "https://roxira.net/en",
    siteName: "Roxira",
    locale: "en_US",
    type: "website",
    images: [
      {
        url: "https://roxira.net/icons/roxira-512.png",
        width: 512,
        height: 512,
        alt: "Roxira",
      },
    ],
  },
};

export default function EnLayout({ children }: { children: ReactNode }) {
  return children;
}
