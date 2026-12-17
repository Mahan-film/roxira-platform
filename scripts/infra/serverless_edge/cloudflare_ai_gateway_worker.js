// SPDX-License-Identifier: Apache-2.0
/**
 * Roxira Serverless AI Gateway Relay (Cloudflare Worker ES Module).
 *
 * Dependencies-free reverse relay for upstream HTTPS/SSE AI APIs and Bifrost.
 * - Constant-time bearer check via `X-Roxira-Edge-Token` vs `env.ROXIRA_EDGE_TOKEN` (fail-closed 401).
 * - Strict allowlist of upstream AI hosts (plus optional validated `env.BIFROST_UPSTREAM_HOST`).
 * - Zero-buffering ReadableStream SSE pass-through with `Cache-Control` and `X-Accel-Buffering: no`.
 * - Zero body or secret logging.
 */

export const ALLOWED_AI_HOSTS = Object.freeze([
  "openrouter.ai",
  "generativelanguage.googleapis.com",
  "api.groq.com",
  "api.cerebras.ai",
  "api.mistral.ai",
]);

const STRIPPED_REQUEST_HEADERS = new Set([
  "connection",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-roxira-edge-token",
  "x-upstream-host",
]);

const IP_LITERAL_RE = /^(?:\d{1,3}\.){3}\d{1,3}$|^\[.*\]$|:/;

/**
 * Constant-time UTF-8 string comparison without early exit on length mismatch.
 */
export function constantTimeEqual(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") {
    return false;
  }
  if (provided.length === 0 || expected.length === 0) {
    return false;
  }
  const enc = new TextEncoder();
  const a = enc.encode(provided);
  const b = enc.encode(expected);
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ba = i < a.length ? a[i] : 0;
    const bb = i < b.length ? b[i] : 0;
    diff |= ba ^ bb;
  }
  return diff === 0;
}

function normalizeAllowedHost(rawHost) {
  if (typeof rawHost !== "string") {
    return null;
  }
  const trimmed = rawHost.trim().toLowerCase().replace(/\.+$/, "");
  if (!trimmed || IP_LITERAL_RE.test(trimmed) || trimmed === "localhost" || trimmed.endsWith(".local")) {
    return null;
  }
  if (trimmed.includes("/") || trimmed.includes("@") || trimmed.includes("?") || trimmed.includes("#")) {
    return null;
  }
  return trimmed;
}

export function buildAllowedHostSet(env) {
  const allowed = new Set(ALLOWED_AI_HOSTS);
  const bifrostHost = normalizeAllowedHost(env && env.BIFROST_UPSTREAM_HOST);
  if (bifrostHost) {
    allowed.add(bifrostHost);
  }
  return allowed;
}

/**
 * Resolve and validate target upstream HTTPS URL from `X-Upstream-Host` or `/proxy/<host>/...`.
 * Fails closed (returns null) if host is missing, non-HTTPS, IP literal, or not allowlisted.
 */
export function resolveUpstreamUrl(request, env) {
  const incoming = new URL(request.url);
  const allowedHosts = buildAllowedHostSet(env);

  let hostCandidate = request.headers.get("x-upstream-host");
  let forwardPath = incoming.pathname;

  if (!hostCandidate && incoming.pathname.startsWith("/proxy/")) {
    const rest = incoming.pathname.slice("/proxy/".length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx === -1) {
      hostCandidate = rest;
      forwardPath = "/";
    } else {
      hostCandidate = rest.slice(0, slashIdx);
      forwardPath = rest.slice(slashIdx);
    }
  }

  const normalized = normalizeAllowedHost(hostCandidate);
  if (!normalized || !allowedHosts.has(normalized)) {
    return null;
  }

  const upstream = new URL(`https://${normalized}${forwardPath}${incoming.search}`);
  if (upstream.protocol !== "https:" || upstream.hostname !== normalized || upstream.port !== "") {
    return null;
  }
  return upstream;
}

export function buildUpstreamHeaders(incomingHeaders) {
  const headers = new Headers();
  incomingHeaders.forEach((value, key) => {
    if (!STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });
  return headers;
}

export function buildDownstreamHeaders(upstreamHeaders) {
  const headers = new Headers(upstreamHeaders);
  const contentType = (headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    headers.set("cache-control", "no-cache, no-transform");
    headers.set("x-accel-buffering", "no");
    if (!contentType.includes("charset=")) {
      headers.set("content-type", "text/event-stream; charset=utf-8");
    }
  }
  return headers;
}

function jsonError(status, code) {
  return new Response(JSON.stringify({ ok: false, error: code }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export default {
  async fetch(request, env, _ctx) {
    const expectedToken = env && typeof env.ROXIRA_EDGE_TOKEN === "string" ? env.ROXIRA_EDGE_TOKEN : "";
    const providedToken = request.headers.get("x-roxira-edge-token") || "";

    if (!constantTimeEqual(providedToken, expectedToken)) {
      return jsonError(401, "unauthorized_edge_token");
    }

    const upstreamUrl = resolveUpstreamUrl(request, env);
    if (!upstreamUrl) {
      return jsonError(403, "upstream_host_forbidden");
    }

    const method = (request.method || "GET").toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    const upstreamReqInit = {
      method,
      headers: buildUpstreamHeaders(request.headers),
      redirect: "manual",
    };
    if (hasBody && request.body !== null) {
      upstreamReqInit.body = request.body;
      upstreamReqInit.duplex = "half";
    }

    const upstreamResponse = await fetch(upstreamUrl.toString(), upstreamReqInit);
    const responseHeaders = buildDownstreamHeaders(upstreamResponse.headers);

    // Direct ReadableStream pass-through without buffering request or response bodies.
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  },
};
