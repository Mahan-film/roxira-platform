import type { MetadataRoute } from "next";
import { headers } from "next/headers";
import { buildManifestForHost } from "@/lib/pwa/brand-manifest";

/**
 * مانیفست وب اپلیکیشن (Web App Manifest) — مسیر Next.js:
 *   app/manifest.ts → /manifest.webmanifest
 *
 * برای هر سه دامنه (roxira.ir، roxira.net و ghazihoushmand.ir) مانیفست ایزوله
 * بر اساس نام برند، زبان، start_url و آیکون‌های PNG اختصاصی سرو می‌شود.
 */
export default async function manifest(): Promise<MetadataRoute.Manifest> {
  const headerList = await headers();
  const host = headerList.get("x-forwarded-host") ?? headerList.get("host") ?? "";
  return buildManifestForHost(host);
}
