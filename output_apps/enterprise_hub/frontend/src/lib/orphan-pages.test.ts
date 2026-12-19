import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  MENU_GROUPS,
  OPERATOR_ITEMS,
  QUICK_CREATE,
  SETTINGS_ITEM,
} from "./nav-menu.ts";

const appRoot = fileURLToPath(new URL("../app/app", import.meta.url));
const srcRoot = fileURLToPath(new URL("..", import.meta.url));

/** Recursively collect source files matching extension filter. */
function walk(dir: string, extFilter: (name: string) => boolean, fileList: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".next" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(full, extFilter, fileList);
    } else if (extFilter(entry)) {
      fileList.push(full);
    }
  }
  return fileList;
}

/** Collect all Next.js App Router page routes under src/app/app. */
function collectAppPages(dir: string, prefix: string): string[] {
  const routes: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry.startsWith("(") || entry.startsWith("@") || entry.startsWith("_")) continue;
      routes.push(...collectAppPages(full, `${prefix}/${entry}`));
    } else if (entry === "page.tsx") {
      routes.push(prefix === "" ? "/app" : prefix);
    }
  }
  return routes;
}

/** Backward-compatibility redirect shims and app root. */
const EXPLAINED_ALLOWLIST: Record<string, string> = {
  "/app": "App shell root entrypoint after authentication / tenant selection.",
  "/app/accounting/cash-boxes": "Legacy redirect shim to /app/money?tab=cash-boxes.",
  "/app/treasury/cash-boxes": "Legacy redirect shim to /app/money?tab=cash-boxes.",
};

const LINK_ATTR_OR_ROUTER_RE =
  /(?:href\s*[:=]\s*(?:\{\s*)?|router\.(?:push|replace)\s*\(\s*)(?:"([^"]+)"|'([^']+)'|`([^`]+)`)/g;

/** Extract concrete and template link targets from a TS/TSX file (ignoring comments). */
function extractLinks(content: string): string[] {
  const withoutComments = content
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const links: string[] = [];
  for (const m of withoutComments.matchAll(LINK_ATTR_OR_ROUTER_RE)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? "";
    if (!raw.startsWith("/app")) continue;
    links.push(raw.split("?")[0].split("#")[0]);
  }
  return links;
}

function linkMatchesRoute(link: string, route: string): boolean {
  if (!route.includes("[")) {
    return link === route;
  }
  const routeSegments = route.split("/");
  const linkSegments = link.split("/");
  if (routeSegments.length !== linkSegments.length) return false;
  return routeSegments.every((seg, idx) =>
    seg.startsWith("[") && seg.endsWith("]")
      ? linkSegments[idx].length > 0
      : seg === linkSegments[idx],
  );
}

const allAppPages = collectAppPages(appRoot, "/app");
const tsFiles = walk(
  srcRoot,
  (name) => (name.endsWith(".tsx") || name.endsWith(".ts")) && !name.endsWith(".test.ts"),
);
const fileLinks = tsFiles.map((file) => ({
  path: file,
  links: extractLinks(readFileSync(file, "utf8")),
}));

const menuHrefs = new Set([
  ...MENU_GROUPS.flatMap((g) => g.items.map((i) => i.href)),
  ...OPERATOR_ITEMS.map((i) => i.href),
  ...QUICK_CREATE.map((i) => i.href.split("?")[0]),
  SETTINGS_ITEM.href,
]);

test("target #1286 and treasury/settings routes have real inbound links", () => {
  const targetPages = [
    "/app/accounting/review",
    "/app/tax/kartable",
    "/app/damages",
    "/app/treasury/petty-cash",
    "/app/treasury/sms",
    "/app/settings/access",
    "/app/settings/api-tokens",
  ];
  for (const route of targetPages) {
    assert.ok(allAppPages.includes(route), `Target page ${route} does not exist on disk`);
    const inMenu = menuHrefs.has(route);
    const hasInboundLink = fileLinks.some(
      (f) => !f.path.endsWith(`${route}/page.tsx`) && f.links.some((l) => linkMatchesRoute(l, route)),
    );
    assert.ok(
      inMenu || hasInboundLink,
      `Expected target page ${route} to have a menu entry or inbound link, but found none.`,
    );
  }
});

test("every app page has an inbound link, menu entry, or explicit explanation", () => {
  const unexplainedOrphans: string[] = [];

  for (const page of allAppPages) {
    if (EXPLAINED_ALLOWLIST[page]) continue;
    if (menuHrefs.has(page)) continue;

    const hasInboundLink = fileLinks.some(
      (f) => !f.path.endsWith(`${page}/page.tsx`) && f.links.some((l) => linkMatchesRoute(l, page)),
    );
    if (!hasInboundLink) {
      unexplainedOrphans.push(page);
    }
  }

  assert.deepEqual(
    unexplainedOrphans,
    [],
    `Found unlinked pages with no explanation: ${unexplainedOrphans.join(", ")}`,
  );
});
