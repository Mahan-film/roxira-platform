/**
 * Bidirectional layout (`dir` / `lang`) and WCAG accessibility helpers.
 *
 * Pure module with zero React/Next runtime imports so it can be shared by
 * server layouts, middleware, client forms, and `node --test` unit tests.
 */

export type TextDir = "ltr" | "rtl";
export type BrandDomainKind = "ghazi" | "roxira-en" | "roxira-fa";

export interface DocumentDirection {
  host: string;
  domain: BrandDomainKind;
  lang: string;
  dir: TextDir;
  isEnglish: boolean;
  isGhazi: boolean;
}

/** Shared skip-link target id for primary `<main>` landmarks. */
export const MAIN_CONTENT_ID = "main-content";

const GHAZI_HOSTS = new Set(["ghazihoushmand.ir", "www.ghazihoushmand.ir"]);
const ROXIRA_IR_HOSTS = new Set(["roxira.ir", "www.roxira.ir"]);
const ROXIRA_NET_HOSTS = new Set(["roxira.net", "www.roxira.net"]);

/** Base language subtags that require right-to-left document flow. */
const RTL_LANG_PREFIXES = new Set(["fa", "ar", "he", "ur", "ps", "ckb"]);

/**
 * Normalizes a raw HTTP Host or comma-separated X-Forwarded-Host header value
 * into a lowercase hostname without port.
 */
export function normalizeRequestHost(rawHost: string | null | undefined): string {
  if (!rawHost) return "";
  return rawHost.split(",")[0].split(":")[0].trim().toLowerCase();
}

/**
 * Returns the brand host kind when the host explicitly identifies one of the
 * three deployment domains, or `null` for loopback/IP/unknown hosts.
 */
export function resolveHostKind(rawHost: string | null | undefined): BrandDomainKind | null {
  const h = normalizeRequestHost(rawHost);
  if (!h) return null;
  if (
    GHAZI_HOSTS.has(h) ||
    h.includes("ghazihoushmand") ||
    h.includes("smartjudge") ||
    h.startsWith("ghazi")
  ) {
    return "ghazi";
  }
  if (ROXIRA_NET_HOSTS.has(h) || h.includes("roxira.net")) {
    return "roxira-en";
  }
  if (ROXIRA_IR_HOSTS.has(h) || h.includes("roxira.ir")) {
    return "roxira-fa";
  }
  return null;
}

/**
 * Chooses the effective host from `x-forwarded-host` and `host`.
 * Prefers `x-forwarded-host` when it identifies a known brand domain; falls
 * back to `host` when `x-forwarded-host` is absent or is a loopback/proxy address.
 */
export function resolveEffectiveHost(
  forwardedHost?: string | null,
  host?: string | null,
): string {
  if (resolveHostKind(forwardedHost) !== null) {
    return normalizeRequestHost(forwardedHost);
  }
  if (resolveHostKind(host) !== null) {
    return normalizeRequestHost(host);
  }
  return normalizeRequestHost(forwardedHost) || normalizeRequestHost(host);
}

/** Returns `true` for RTL locales (e.g. `fa`, `fa-IR`, `ar`, `ar-AE`). */
export function isRtlLocale(locale: string | null | undefined): boolean {
  if (!locale) return false;
  const base = locale.trim().toLowerCase().split(/[-_]/)[0];
  return RTL_LANG_PREFIXES.has(base);
}

/**
 * Resolves `<html lang dir>` consistently for all three domains and optional
 * explicit locale overrides.
 *
 * - `roxira.net` defaults to `lang="en"` and `dir="ltr"` unless an explicit RTL locale is passed.
 * - `ghazihoushmand.ir` and `roxira.ir` default to `lang="fa"` and `dir="rtl"`.
 */
export function resolveDocumentDirection(input: {
  forwardedHost?: string | null;
  host?: string | null;
  locale?: string | null;
}): DocumentDirection {
  const effectiveHost = resolveEffectiveHost(input.forwardedHost, input.host);
  const domain: BrandDomainKind = resolveHostKind(effectiveHost) ?? "roxira-fa";
  const explicitLocale = input.locale?.trim().toLowerCase() || null;

  if (explicitLocale) {
    const rtl = isRtlLocale(explicitLocale);
    return {
      host: effectiveHost,
      domain,
      lang: explicitLocale,
      dir: rtl ? "rtl" : "ltr",
      isEnglish: !rtl && explicitLocale.split(/[-_]/)[0] === "en",
      isGhazi: domain === "ghazi",
    };
  }

  if (domain === "roxira-en") {
    return {
      host: effectiveHost,
      domain,
      lang: "en",
      dir: "ltr",
      isEnglish: true,
      isGhazi: false,
    };
  }

  return {
    host: effectiveHost,
    domain,
    lang: "fa",
    dir: "rtl",
    isEnglish: false,
    isGhazi: domain === "ghazi",
  };
}

/**
 * Builds deterministic `aria-invalid` and `aria-describedby` props linking a
 * form field to its inline validation error message.
 */
export function buildErrorDescribedBy(
  fieldId: string,
  hasError: boolean,
  existingDescribedBy?: string,
): {
  errorId: string;
  "aria-invalid"?: true;
  "aria-describedby"?: string;
} {
  const errorId = `${fieldId}-error`;
  const existing = existingDescribedBy?.trim() ?? "";

  if (!hasError) {
    return existing ? { errorId, "aria-describedby": existing } : { errorId };
  }

  const ids = existing ? existing.split(/\s+/).filter(Boolean) : [];
  if (!ids.includes(errorId)) ids.push(errorId);

  return {
    errorId,
    "aria-invalid": true,
    "aria-describedby": ids.join(" "),
  };
}

/**
 * Ensures icon-only buttons always carry a non-empty accessible name.
 * Fails closed by throwing when given an empty or whitespace-only label.
 */
export function ensureIconButtonAriaProps(label: string): {
  type: "button";
  "aria-label": string;
} {
  const trimmed = label.trim();
  if (!trimmed) {
    throw new Error("Icon-only button requires a non-empty aria-label");
  }
  return {
    type: "button",
    "aria-label": trimmed,
  };
}

/** Physical horizontal Tailwind classes that break RTL/LTR bidirectional mirroring. */
export const PHYSICAL_DIRECTION_CLASS_RE =
  /(?<![:\w-])(?:ml|mr|pl|pr)-(?:\d+(?:\.\d+)?|px|auto|\[[^\]]+\])|(?<![:\w-])text-(?:left|right)\b|(?<![:\w-])border-[lr](?:-\d+)?\b|(?<![:\w-])(?:left|right)-(?:0|\d+(?:\.\d+)?|px|full|auto|\[[^\]]+\])(?!\w)/g;

/** Finds legacy physical horizontal Tailwind directional classes in JSX/TSX source. */
export function findPhysicalDirectionClasses(source: string): string[] {
  const matches = source.match(PHYSICAL_DIRECTION_CLASS_RE);
  return matches ? [...matches] : [];
}

/**
 * Checks whether an inline link class string satisfies WCAG `link-in-text-block`
 * distinguishability via a persistent underline utility (not hover-only).
 */
export function hasAccessibleLinkStyle(className: string): boolean {
  const tokens = className.trim().split(/\s+/).filter(Boolean);
  return tokens.includes("underline");
}
