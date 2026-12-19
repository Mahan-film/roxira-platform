import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { resolveSeoDomain, SITE_ORIGINS } from "./site-domains.ts";
import { buildHostMetadata } from "../pwa/brand-manifest.ts";

const FRONTEND_SRC = path.resolve(import.meta.dirname, "../..");

test("resolveSeoDomain maps primary, www, port-suffixed, proxy-chained, and fallback hosts", () => {
  assert.equal(resolveSeoDomain("roxira.ir"), "roxira.ir");
  assert.equal(resolveSeoDomain("www.roxira.ir:443"), "roxira.ir");
  assert.equal(resolveSeoDomain("roxira.net"), "roxira.net");
  assert.equal(resolveSeoDomain("WWW.ROXIRA.NET"), "roxira.net");
  assert.equal(resolveSeoDomain("roxira.net, 127.0.0.1"), "roxira.net");
  assert.equal(resolveSeoDomain("ghazihoushmand.ir"), "ghazihoushmand.ir");
  assert.equal(resolveSeoDomain("www.ghazihoushmand.ir:3001"), "ghazihoushmand.ir");
  assert.equal(resolveSeoDomain("ghazihoushmand.ir, proxy.internal"), "ghazihoushmand.ir");
  assert.equal(resolveSeoDomain("127.0.0.1:3001"), "roxira.ir");
  assert.equal(resolveSeoDomain(null), "roxira.ir");
});

test("SITE_ORIGINS uses https origins with no trailing slashes", () => {
  for (const [domain, origin] of Object.entries(SITE_ORIGINS)) {
    assert.equal(origin, `https://${domain}`);
    assert.equal(origin.endsWith("/"), false);
  }
});

test("robots.ts disallows /app, /en/app, and /admin across hosts and allows legal crawlers", () => {
  const src = readFileSync(path.join(FRONTEND_SRC, "app/robots.ts"), "utf8");
  assert.match(src, /"\/app"/);
  assert.match(src, /"\/app\/"/);
  assert.match(src, /"\/en\/app"/);
  assert.match(src, /"\/en\/app\/"/);
  assert.match(src, /"\/admin"/);
  assert.match(src, /"\/admin\/"/);
  assert.match(src, /x-forwarded-host/);
  assert.match(src, /SITE_ORIGINS\[domain\]/);
  assert.match(src, /Googlebot/);
});

test("sitemap.ts and sitemap_index.xml resolve host via x-forwarded-host and stay origin-scoped", () => {
  const sitemapSrc = readFileSync(path.join(FRONTEND_SRC, "app/sitemap.ts"), "utf8");
  assert.match(sitemapSrc, /x-forwarded-host/);
  assert.match(sitemapSrc, /resolveSeoDomain/);
  assert.match(sitemapSrc, /SITE_ORIGINS\[domain\]/);
  assert.doesNotMatch(sitemapSrc, /path:\s*"\/app/);

  const indexSrc = readFileSync(path.join(FRONTEND_SRC, "app/sitemap_index.xml/route.ts"), "utf8");
  assert.match(indexSrc, /x-forwarded-host/);
  assert.match(indexSrc, /SITE_ORIGINS\[domain\]/);
});

test("roxira.ir/ and roxira.net/en export mutual fa/en/x-default hreflang pairs and og:image", () => {
  const faHome = readFileSync(path.join(FRONTEND_SRC, "app/page.tsx"), "utf8");
  assert.match(faHome, /canonical:\s*"https:\/\/roxira\.ir\/"/);
  assert.match(faHome, /fa:\s*"https:\/\/roxira\.ir\/"/);
  assert.match(faHome, /en:\s*"https:\/\/roxira\.net\/en"/);
  assert.match(faHome, /"x-default":\s*"https:\/\/roxira\.net\/en"/);
  assert.match(faHome, /https:\/\/roxira\.ir\/icons\/roxira-512\.png/);

  const enLayout = readFileSync(path.join(FRONTEND_SRC, "app/en/layout.tsx"), "utf8");
  assert.match(enLayout, /canonical:\s*"https:\/\/roxira\.net"/);
  assert.match(enLayout, /fa:\s*"https:\/\/roxira\.ir\/"/);
  assert.match(enLayout, /"fa-IR":\s*"https:\/\/roxira\.ir\/"/);
  assert.match(enLayout, /en:\s*"https:\/\/roxira\.net\/en"/);
  assert.match(enLayout, /"x-default":\s*"https:\/\/roxira\.net\/en"/);
  assert.match(enLayout, /https:\/\/roxira\.net\/icons\/roxira-512\.png/);
});

test("public Ghazi and shared routes emit canonical and og:image metadata without cross-brand leaks", () => {
  const ghaziRoutes = [
    "app/home-ghazi/page.tsx",
    "app/about/page.tsx",
    "app/services/page.tsx",
    "app/plans/page.tsx",
    "app/technology/page.tsx",
    "app/laws/page.tsx",
    "app/guides/page.tsx",
    "app/guides/[slug]/page.tsx",
    "app/guide/page.tsx",
    "app/regulations/page.tsx",
    "app/coverage/page.tsx",
  ];
  for (const rel of ghaziRoutes) {
    const src = readFileSync(path.join(FRONTEND_SRC, rel), "utf8");
    assert.match(src, /alternates:\s*\{\s*canonical\b/, `${rel} missing canonical`);
    assert.match(src, /openGraph:/, `${rel} missing openGraph`);
    assert.match(src, /images:/, `${rel} missing openGraph.images`);
    assert.doesNotMatch(src, /https:\/\/roxira\.(ir|net)/, `${rel} leaks roxira origin`);
  }

  for (const rel of ["app/privacy/page.tsx", "app/terms/page.tsx", "app/security/page.tsx"]) {
    const src = readFileSync(path.join(FRONTEND_SRC, rel), "utf8");
    assert.match(src, /resolveSeoDomain/, `${rel} must be host-aware`);
    assert.match(src, /canonical:\s*`\$\{origin\}\//, `${rel} missing host-aware canonical`);
    assert.match(src, /images:/, `${rel} missing openGraph.images`);
  }
});

test("buildHostMetadata sets per-host openGraph images with ghazihoushmand.ir isolated", () => {
  const ghazi = buildHostMetadata("ghazihoushmand.ir");
  const ghaziOgImages = (ghazi.openGraph as { images?: Array<{ url: string }> })?.images ?? [];
  assert.equal(ghaziOgImages[0]?.url, "https://ghazihoushmand.ir/icons/ghazi-512.png");
  assert.doesNotMatch(JSON.stringify(ghazi), /roxira\.(ir|net)/);

  const en = buildHostMetadata("roxira.net");
  const enOgImages = (en.openGraph as { images?: Array<{ url: string }> })?.images ?? [];
  assert.equal(enOgImages[0]?.url, "https://roxira.net/icons/roxira-512.png");
  const enLangs = en.alternates?.languages as Record<string, string> | undefined;
  assert.equal(enLangs?.fa, "https://roxira.ir/");
  assert.equal(enLangs?.en, "https://roxira.net/en");
  assert.equal(enLangs?.["x-default"], "https://roxira.net/en");

  const fa = buildHostMetadata("roxira.ir");
  const faOgImages = (fa.openGraph as { images?: Array<{ url: string }> })?.images ?? [];
  assert.equal(faOgImages[0]?.url, "https://roxira.ir/icons/roxira-512.png");
  assert.doesNotMatch(JSON.stringify(fa), /ghazihoushmand\.ir/);
});
