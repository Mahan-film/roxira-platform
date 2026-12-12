import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  buildHostMetadata,
  buildManifestForHost,
  resolveBrandHost,
} from "./brand-manifest.ts";

const FRONTEND_ROOT = path.resolve(import.meta.dirname, "../../..");

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(buf.subarray(0, 8).compare(pngMagic), 0, `${filePath} must be PNG`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

test("resolveBrandHost distinguishes the three brands cleanly", () => {
  assert.equal(resolveBrandHost("ghazihoushmand.ir"), "ghazi");
  assert.equal(resolveBrandHost("www.ghazihoushmand.ir:443"), "ghazi");
  assert.equal(resolveBrandHost("roxira.net"), "roxira-en");
  assert.equal(resolveBrandHost("www.roxira.net"), "roxira-en");
  assert.equal(resolveBrandHost("roxira.ir"), "roxira-fa");
  assert.equal(resolveBrandHost("localhost:3001"), "roxira-fa");
});

test("buildManifestForHost emits valid installable manifest per brand without icon leaks", () => {
  const fa = buildManifestForHost("roxira.ir");
  assert.equal(fa.name, "روکسیرا");
  assert.equal(fa.short_name, "روکسیرا");
  assert.equal(fa.start_url, "/app?source=pwa");
  assert.equal(fa.dir, "rtl");
  assert.equal(fa.lang, "fa");
  assert.equal(fa.display, "standalone");
  assert.ok(fa.icons?.some((i) => i.src === "/icons/roxira-192.png" && i.sizes === "192x192" && i.type === "image/png"));
  assert.ok(fa.icons?.some((i) => i.src === "/icons/roxira-512.png" && i.sizes === "512x512" && i.type === "image/png"));
  assert.ok(fa.icons?.some((i) => i.src === "/icons/roxira-maskable-512.png" && i.purpose === "maskable"));
  assert.ok(!fa.icons?.some((i) => i.src.includes("ghazi")));

  const en = buildManifestForHost("roxira.net");
  assert.equal(en.name, "Roxira");
  assert.equal(en.short_name, "Roxira");
  assert.equal(en.start_url, "/en/app?source=pwa");
  assert.equal(en.dir, "ltr");
  assert.equal(en.lang, "en");
  assert.equal(en.display, "standalone");
  assert.ok(en.icons?.some((i) => i.src === "/icons/roxira-192.png"));
  assert.ok(!en.icons?.some((i) => i.src.includes("ghazi")));

  const ghazi = buildManifestForHost("ghazihoushmand.ir");
  assert.equal(ghazi.name, "قاضی هوشمند");
  assert.equal(ghazi.short_name, "قاضی هوشمند");
  assert.equal(ghazi.start_url, "/chat?source=pwa");
  assert.equal(ghazi.dir, "rtl");
  assert.equal(ghazi.lang, "fa");
  assert.equal(ghazi.display, "standalone");
  assert.ok(ghazi.icons?.some((i) => i.src === "/icons/ghazi-192.png" && i.sizes === "192x192" && i.type === "image/png"));
  assert.ok(ghazi.icons?.some((i) => i.src === "/icons/ghazi-512.png" && i.sizes === "512x512" && i.type === "image/png"));
  assert.ok(ghazi.icons?.some((i) => i.src === "/icons/ghazi-maskable-512.png" && i.purpose === "maskable"));
  assert.ok(!ghazi.icons?.some((i) => i.src.includes("roxira")));
});

test("buildHostMetadata includes appleWebApp and brand-isolated PNG icons", () => {
  const cases = [
    { host: "roxira.ir", title: "روکسیرا", apple: "/icons/roxira-180.png", forbid: "ghazi" },
    { host: "roxira.net", title: "Roxira", apple: "/icons/roxira-180.png", forbid: "ghazi" },
    { host: "ghazihoushmand.ir", title: "قاضی هوشمند", apple: "/icons/ghazi-180.png", forbid: "roxira" },
  ] as const;

  for (const c of cases) {
    const meta = buildHostMetadata(c.host);
    const appleWebApp = meta.appleWebApp as { capable?: boolean; title?: string };
    assert.equal(appleWebApp?.capable, true);
    assert.equal(appleWebApp?.title, c.title);
    const icons = meta.icons as { apple?: Array<{ url: string; sizes?: string; type?: string }> };
    assert.equal(icons?.apple?.[0]?.url, c.apple);
    assert.equal(icons?.apple?.[0]?.sizes, "180x180");
    assert.ok(!JSON.stringify(meta.icons).includes(c.forbid));
  }
});

test("all referenced PWA PNG icons exist on disk with exact pixel dimensions", () => {
  const expected: Array<[string, number]> = [
    ["public/icons/ghazi-180.png", 180],
    ["public/icons/ghazi-192.png", 192],
    ["public/icons/ghazi-512.png", 512],
    ["public/icons/ghazi-maskable-512.png", 512],
    ["public/icons/roxira-180.png", 180],
    ["public/icons/roxira-192.png", 192],
    ["public/icons/roxira-512.png", 512],
    ["public/icons/roxira-maskable-512.png", 512],
  ];
  for (const [rel, size] of expected) {
    const dims = readPngDimensions(path.join(FRONTEND_ROOT, rel));
    assert.deepEqual(dims, { width: size, height: size }, `${rel} should be ${size}x${size}`);
  }
});
