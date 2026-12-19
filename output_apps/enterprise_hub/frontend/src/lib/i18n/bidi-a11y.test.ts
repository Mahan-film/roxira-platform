// Run: node --test src/lib/i18n/bidi-a11y.test.ts
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import {
  MAIN_CONTENT_ID,
  buildErrorDescribedBy,
  ensureIconButtonAriaProps,
  findPhysicalDirectionClasses,
  hasAccessibleLinkStyle,
  isRtlLocale,
  normalizeRequestHost,
  resolveDocumentDirection,
  resolveEffectiveHost,
  resolveHostKind,
} from "./bidi-a11y.ts";

const FRONTEND_DIR = path.resolve(import.meta.dirname, "../../..");

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(FRONTEND_DIR, relPath), "utf8");
}

test("normalizeRequestHost strips proxy chains, ports, whitespace, and casing", () => {
  assert.equal(normalizeRequestHost("  Roxira.NET:443, 10.0.0.2 "), "roxira.net");
  assert.equal(normalizeRequestHost("www.ghazihoushmand.ir:3001"), "www.ghazihoushmand.ir");
  assert.equal(normalizeRequestHost(null), "");
  assert.equal(normalizeRequestHost(undefined), "");
});

test("resolveHostKind distinguishes the three domains and returns null for loopback/IPs", () => {
  assert.equal(resolveHostKind("roxira.net"), "roxira-en");
  assert.equal(resolveHostKind("www.roxira.net:443"), "roxira-en");
  assert.equal(resolveHostKind("roxira.ir"), "roxira-fa");
  assert.equal(resolveHostKind("www.roxira.ir"), "roxira-fa");
  assert.equal(resolveHostKind("ghazihoushmand.ir"), "ghazi");
  assert.equal(resolveHostKind("www.ghazihoushmand.ir"), "ghazi");
  assert.equal(resolveHostKind("127.0.0.1:3001"), null);
  assert.equal(resolveHostKind("localhost:3001"), null);
});

test("resolveEffectiveHost prefers recognized x-forwarded-host and falls back to recognized host", () => {
  assert.equal(resolveEffectiveHost("roxira.net, 127.0.0.1", "127.0.0.1:3001"), "roxira.net");
  assert.equal(resolveEffectiveHost("127.0.0.1:3001", "roxira.net"), "roxira.net");
  assert.equal(resolveEffectiveHost(null, "ghazihoushmand.ir"), "ghazihoushmand.ir");
  assert.equal(resolveEffectiveHost("127.0.0.1:3001", "localhost:3001"), "127.0.0.1");
});

test("isRtlLocale identifies RTL and LTR locales accurately", () => {
  for (const rtl of ["fa", "fa-IR", "ar", "ar-AE", "he", "ur", "ps", "ckb"]) {
    assert.equal(isRtlLocale(rtl), true, `${rtl} should be RTL`);
  }
  for (const ltr of ["en", "en-US", "de", "ms", "tr", "", null, undefined]) {
    assert.equal(isRtlLocale(ltr), false, `${String(ltr)} should be LTR`);
  }
});

test("resolveDocumentDirection isolates roxira.net LTR vs roxira.ir/ghazihoushmand.ir RTL", () => {
  assert.deepEqual(resolveDocumentDirection({ host: "roxira.net" }), {
    host: "roxira.net",
    domain: "roxira-en",
    lang: "en",
    dir: "ltr",
    isEnglish: true,
    isGhazi: false,
  });

  // Loopback x-forwarded-host must never force RTL onto roxira.net
  const netBehindLoopback = resolveDocumentDirection({
    forwardedHost: "127.0.0.1:3001",
    host: "roxira.net",
  });
  assert.equal(netBehindLoopback.dir, "ltr");
  assert.equal(netBehindLoopback.lang, "en");
  assert.equal(netBehindLoopback.isEnglish, true);

  assert.deepEqual(resolveDocumentDirection({ host: "roxira.ir" }), {
    host: "roxira.ir",
    domain: "roxira-fa",
    lang: "fa",
    dir: "rtl",
    isEnglish: false,
    isGhazi: false,
  });

  assert.deepEqual(resolveDocumentDirection({ host: "ghazihoushmand.ir" }), {
    host: "ghazihoushmand.ir",
    domain: "ghazi",
    lang: "fa",
    dir: "rtl",
    isEnglish: false,
    isGhazi: true,
  });

  // Explicit locale override supports Arabic/Persian RTL and English LTR on any host
  const netArabic = resolveDocumentDirection({ host: "roxira.net", locale: "ar-AE" });
  assert.equal(netArabic.dir, "rtl");
  assert.equal(netArabic.lang, "ar-ae");
  assert.equal(netArabic.isEnglish, false);

  const irEnglish = resolveDocumentDirection({ host: "roxira.ir", locale: "en-US" });
  assert.equal(irEnglish.dir, "ltr");
  assert.equal(irEnglish.lang, "en-us");
  assert.equal(irEnglish.isEnglish, true);

  // Unknown host fails safe to roxira-fa RTL
  const unknown = resolveDocumentDirection({ host: "192.0.2.1" });
  assert.equal(unknown.domain, "roxira-fa");
  assert.equal(unknown.dir, "rtl");
  assert.equal(unknown.lang, "fa");
});

test("buildErrorDescribedBy links validation errors and preserves existing descriptions", () => {
  assert.deepEqual(buildErrorDescribedBy("email", false), { errorId: "email-error" });
  assert.deepEqual(buildErrorDescribedBy("email", false, "email-hint"), {
    errorId: "email-error",
    "aria-describedby": "email-hint",
  });
  assert.deepEqual(buildErrorDescribedBy("email", true), {
    errorId: "email-error",
    "aria-invalid": true,
    "aria-describedby": "email-error",
  });
  assert.deepEqual(buildErrorDescribedBy("email", true, "email-hint"), {
    errorId: "email-error",
    "aria-invalid": true,
    "aria-describedby": "email-hint email-error",
  });
  assert.deepEqual(buildErrorDescribedBy("email", true, "email-error"), {
    errorId: "email-error",
    "aria-invalid": true,
    "aria-describedby": "email-error",
  });
});

test("ensureIconButtonAriaProps trims valid labels and fails closed on empty labels", () => {
  assert.deepEqual(ensureIconButtonAriaProps("  Close dialog  "), {
    type: "button",
    "aria-label": "Close dialog",
  });
  assert.throws(() => ensureIconButtonAriaProps(""));
  assert.throws(() => ensureIconButtonAriaProps("   \t\n  "));
});

test("findPhysicalDirectionClasses catches physical utilities and ignores logical ones", () => {
  const bad = 'className="ml-2 mr-4 pl-3 pr-1 text-left text-right border-l-2 right-0"';
  assert.deepEqual(findPhysicalDirectionClasses(bad), [
    "ml-2",
    "mr-4",
    "pl-3",
    "pr-1",
    "text-left",
    "text-right",
    "border-l-2",
    "right-0",
  ]);
  const good = 'className="ms-2 me-4 ps-3 pe-1 text-start text-end border-s-2 end-0"';
  assert.deepEqual(findPhysicalDirectionClasses(good), []);
});

test("hasAccessibleLinkStyle requires persistent underline, not hover-only", () => {
  assert.equal(hasAccessibleLinkStyle("text-amber-300 underline underline-offset-4"), true);
  assert.equal(hasAccessibleLinkStyle("text-amber-300 hover:underline"), false);
});

test("source guard: root layout and middleware enforce dynamic dir/lang isolation", () => {
  const layout = readSrc("src/app/layout.tsx");
  assert.ok(layout.includes("resolveDocumentDirection"), "layout.tsx must use resolveDocumentDirection");
  assert.ok(layout.includes("lang={lang}"), "layout.tsx must bind dynamic html lang");
  assert.ok(layout.includes("dir={dir}"), "layout.tsx must bind dynamic html dir");
  assert.ok(!layout.includes('dir="rtl"'), "layout.tsx must not hardcode dir=rtl");

  const mw = readSrc("src/middleware.ts");
  assert.ok(
    mw.includes("resolveEffectiveHost"),
    "middleware.ts must resolve host via resolveEffectiveHost",
  );
  assert.ok(
    mw.includes('url.pathname = "/en"'),
    "middleware.ts must rewrite roxira.net/ to /en",
  );
  assert.ok(
    !mw.includes("return NextResponse.next();"),
    "middleware.ts must always forward requestHeaders on NextResponse.next",
  );
});

test("source guard: public EN, contact, and app shell keep logical CSS, labels, and skip-link target", () => {
  const logicalOnlyFiles = [
    "src/app/en/page.tsx",
    "src/components/en/en-settlement-panel.tsx",
    "src/components/en/passkey-login-button.tsx",
    "src/components/en/ModuleSandboxModal.tsx",
  ];
  for (const file of logicalOnlyFiles) {
    const src = readSrc(file);
    assert.ok(!src.includes('dir="rtl"'), `${file} must not hardcode dir="rtl"`);
    assert.deepEqual(
      findPhysicalDirectionClasses(src),
      [],
      `${file} must use logical directional Tailwind classes`,
    );
    assert.ok(
      !src.includes("placeholder-slate-500") &&
        !src.includes("placeholder:text-slate-600") &&
        !src.includes("text-slate-500"),
      `${file} must not use low-contrast slate-500/600 text/placeholder classes on dark backgrounds`,
    );
  }

  // Every <input>/<select> in ModuleSandboxModal must have aria-label or id (for htmlFor)
  const sandbox = readSrc("src/components/en/ModuleSandboxModal.tsx");
  const controls = sandbox.match(/<(?:input|select)\b[\s\S]*?>/g) ?? [];
  assert.ok(controls.length >= 12, "Expected ModuleSandboxModal interactive controls");
  for (const tag of controls) {
    assert.ok(
      tag.includes("aria-label=") || tag.includes("id="),
      `Unlabeled control in ModuleSandboxModal.tsx: ${tag}`,
    );
  }

  // Contact page must not force dir="rtl" and form must wire aria-invalid + aria-describedby
  const contactPage = readSrc("src/app/contact/page.tsx");
  assert.ok(!contactPage.includes('dir="rtl"'), "contact/page.tsx must not hardcode dir=rtl");
  assert.ok(contactPage.includes("id={MAIN_CONTENT_ID}"), "contact/page.tsx main landmark must expose #main-content");

  const salesForm = readSrc("src/components/contact/enterprise-sales-form.tsx");
  assert.ok(salesForm.includes("buildErrorDescribedBy"), "enterprise-sales-form.tsx must use buildErrorDescribedBy");
  assert.ok(salesForm.includes('aria-invalid='), "enterprise-sales-form.tsx must expose aria-invalid");
  assert.ok(salesForm.includes('aria-describedby='), "enterprise-sales-form.tsx must expose aria-describedby");
  assert.ok(!salesForm.includes("placeholder:text-slate-600"), "enterprise-sales-form.tsx placeholder contrast must be upgraded");

  // AppShell must include skip link targeting #main-content and matching <main id={MAIN_CONTENT_ID}>
  const appShell = readSrc("src/components/app/app-shell.tsx");
  assert.ok(appShell.includes(`href={\`#\${MAIN_CONTENT_ID}\`}`), "app-shell.tsx must render skip link to #main-content");
  assert.ok(appShell.includes("id={MAIN_CONTENT_ID}"), "app-shell.tsx main landmark must expose #main-content");
  assert.equal(MAIN_CONTENT_ID, "main-content");

  // Laws page inline links must retain persistent underline (WCAG link-in-text-block)
  const lawsPage = readSrc("src/app/laws/page.tsx");
  const inlineLinks = lawsPage.match(/<Link[^>]*text-amber-300[^>]*>/g) ?? [];
  assert.ok(inlineLinks.length >= 2, "Expected inline links in laws/page.tsx");
  for (const tag of inlineLinks) {
    const classMatch = tag.match(/className="([^"]+)"/);
    assert.ok(classMatch && hasAccessibleLinkStyle(classMatch[1]), `Inline link missing underline: ${tag}`);
  }
});
