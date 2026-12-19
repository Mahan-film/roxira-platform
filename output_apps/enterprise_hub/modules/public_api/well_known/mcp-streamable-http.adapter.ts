/**
 * MCP Streamable HTTP Stateless Adapter (`2026-07-28` primary, `2025-06-18` compat).
 *
 * Spec reference:
 *   https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
 *
 * Upstream license attribution (R47 Stage-2):
 *   Model Context Protocol specification/SDK is transitioning MIT -> Apache-2.0
 *   (code/specs) and CC-BY-4.0 (docs). Retain both MIT and Apache-2.0 notices.
 *
 * Security invariants:
 *   - Strict Origin allowlist validation -> HTTP 403 Forbidden (DNS rebinding / CSRF defense).
 *   - Fail-closed `Mcp-*` header validation (no unknown/array/CRLF/unsupported headers).
 *   - HTTP POST only (`GET` SSE stream opening removed in 2026-07-28 -> 405 Method Not Allowed).
 *   - JSON-RPC batch arrays (`[...]`) rejected with `-32600` per 2025-06-18 & 2026-07-28.
 *   - Valid JSON-RPC notifications (no `id`) return HTTP 202 Accepted with empty body.
 *   - `server/discover` runs statelessly without `Mcp-Session-Id` or `initialize` handshake.
 */

export const MCP_PROTOCOL_VERSION_2026 = '2026-07-28' as const;
export const MCP_PROTOCOL_VERSION_2025 = '2025-06-18' as const;

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  MCP_PROTOCOL_VERSION_2026,
  MCP_PROTOCOL_VERSION_2025,
] as const;

export type McpProtocolVersion = (typeof SUPPORTED_MCP_PROTOCOL_VERSIONS)[number];

export const JSON_RPC_VERSION = '2.0' as const;

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export const MCP_HEADER_PROTOCOL_VERSION = 'mcp-protocol-version' as const;
export const MCP_HEADER_SESSION_ID = 'mcp-session-id' as const;

const DEFAULT_ALLOWED_MCP_HEADERS: ReadonlySet<string> = new Set([
  MCP_HEADER_PROTOCOL_VERSION,
  MCP_HEADER_SESSION_ID,
]);

const SAFE_SESSION_ID_REGEX = /^[A-Za-z0-9._~-]{1,128}$/;
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

export type RawHttpHeaders = Record<string, string | string[] | undefined>;

export interface McpHeaderValidationOptions {
  /** Allowed exact Origin strings (e.g. `['https://app.roxira.ai']`). */
  allowedOrigins: ReadonlyArray<string>;
  /** When true, missing `Origin` header is rejected with 403 Forbidden. Default: false. */
  requireOrigin?: boolean;
  /** When true, missing `Mcp-Protocol-Version` header is rejected with 400. Default: false. */
  requireProtocolVersionHeader?: boolean;
  /** Default version when `Mcp-Protocol-Version` is omitted and not required. */
  defaultProtocolVersion?: McpProtocolVersion;
  /** Extra lowercased `mcp-*` headers permitted beyond protocol-version and session-id. */
  extraAllowedMcpHeaders?: ReadonlyArray<string>;
  /** Enforce `Content-Type: application/json` when header is present or required. */
  requireJsonContentType?: boolean;
}

export interface McpServerInfo {
  name: string;
  version: string;
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerCapabilities {
  tools?: { listChanged?: boolean };
  resources?: { subscribe?: boolean; listChanged?: boolean };
  prompts?: { listChanged?: boolean };
  logging?: Record<string, never>;
}

export interface McpRequestContext {
  protocolVersion: McpProtocolVersion;
  origin?: string;
  sessionId?: string;
  method: string;
}

export interface McpStatelessHandlers {
  serverInfo: McpServerInfo;
  capabilities?: McpServerCapabilities;
  listTools?: (ctx: McpRequestContext) => Promise<McpToolDescriptor[]> | McpToolDescriptor[];
  callTool?: (
    name: string,
    args: Record<string, unknown>,
    ctx: McpRequestContext,
  ) => Promise<unknown> | unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: typeof JSON_RPC_VERSION;
  id: string | number | null;
  error: JsonRpcErrorObject;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: typeof JSON_RPC_VERSION;
  id: string | number;
  result: unknown;
}

export interface McpHttpResult {
  status: number;
  headers: Record<string, string>;
  body: JsonRpcSuccessResponse | JsonRpcErrorResponse | undefined;
  kind: 'response' | 'notification' | 'error';
  protocolVersion: McpProtocolVersion;
  method?: string;
}

export interface McpPostRequestInput {
  httpMethod?: string;
  headers: RawHttpHeaders;
  body: unknown;
}

export class McpTransportError extends Error {
  constructor(
    public readonly status: number,
    public readonly rpcCode: number,
    message: string,
    public readonly responseHeaders: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'McpTransportError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lookupHeader(headers: RawHttpHeaders, targetLower: string): string | string[] | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === targetLower) {
      return value;
    }
  }
  return undefined;
}

function normalizeOriginAllowlist(allowedOrigins: ReadonlyArray<string>): Set<string> {
  const normalized = new Set<string>();
  for (const entry of allowedOrigins) {
    if (typeof entry !== 'string' || entry.length === 0 || CONTROL_CHAR_REGEX.test(entry)) {
      continue;
    }
    const trimmed = entry.trim();
    if (trimmed !== entry) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      if (parsed.username || parsed.password) continue;
      if (parsed.origin === trimmed) {
        normalized.add(parsed.origin);
      }
    } catch {
      continue;
    }
  }
  return normalized;
}

/**
 * Strictly validates the HTTP `Origin` header against an explicit allowlist.
 * Throws `McpTransportError` with HTTP 403 Forbidden on any disallowed, malformed,
 * null, multi-valued, or path-bearing Origin header.
 */
export function validateMcpOrigin(
  headers: RawHttpHeaders,
  allowedOrigins: ReadonlyArray<string>,
  requireOrigin = false,
): string | undefined {
  const raw = lookupHeader(headers, 'origin');
  if (raw === undefined) {
    if (requireOrigin) {
      throw new McpTransportError(
        403,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Forbidden: missing Origin header',
      );
    }
    return undefined;
  }

  if (Array.isArray(raw) || typeof raw !== 'string') {
    throw new McpTransportError(
      403,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Forbidden: invalid Origin header value',
    );
  }

  if (raw.length === 0 || raw !== raw.trim() || CONTROL_CHAR_REGEX.test(raw) || raw === 'null') {
    throw new McpTransportError(
      403,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Forbidden: disallowed Origin header',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new McpTransportError(
      403,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Forbidden: malformed Origin header',
    );
  }

  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.origin !== raw
  ) {
    throw new McpTransportError(
      403,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Forbidden: non-canonical Origin header',
    );
  }

  const allowSet = normalizeOriginAllowlist(allowedOrigins);
  if (!allowSet.has(parsed.origin)) {
    throw new McpTransportError(
      403,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Forbidden: Origin is not allowlisted',
    );
  }

  return parsed.origin;
}

/**
 * Validates `Mcp-*` protocol headers fail-closed.
 * Rejects unknown `Mcp-*` headers, multi-valued headers, control characters,
 * unsupported protocol versions, and stateful `Mcp-Session-Id` on `2026-07-28`.
 */
export function validateMcpProtocolHeaders(
  headers: RawHttpHeaders,
  options: Omit<McpHeaderValidationOptions, 'allowedOrigins' | 'requireOrigin'> = {},
): { protocolVersion: McpProtocolVersion; sessionId?: string } {
  const allowedMcpHeaders = new Set(DEFAULT_ALLOWED_MCP_HEADERS);
  for (const extra of options.extraAllowedMcpHeaders ?? []) {
    allowedMcpHeaders.add(extra.toLowerCase());
  }

  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const lowerKey = rawKey.toLowerCase();
    if (!lowerKey.startsWith('mcp-')) continue;

    if (!allowedMcpHeaders.has(lowerKey)) {
      throw new McpTransportError(
        400,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        `Unsupported MCP protocol header: ${lowerKey}`,
      );
    }

    if (Array.isArray(rawValue) || typeof rawValue !== 'string') {
      throw new McpTransportError(
        400,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        `Invalid multi-valued MCP header: ${lowerKey}`,
      );
    }

    if (rawValue.length === 0 || rawValue !== rawValue.trim() || CONTROL_CHAR_REGEX.test(rawValue)) {
      throw new McpTransportError(
        400,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        `Malformed MCP header value: ${lowerKey}`,
      );
    }
  }

  const rawVersion = lookupHeader(headers, MCP_HEADER_PROTOCOL_VERSION);
  let protocolVersion: McpProtocolVersion;
  if (rawVersion === undefined) {
    if (options.requireProtocolVersionHeader) {
      throw new McpTransportError(
        400,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Missing required Mcp-Protocol-Version header',
      );
    }
    protocolVersion = options.defaultProtocolVersion ?? MCP_PROTOCOL_VERSION_2026;
  } else {
    if (typeof rawVersion !== 'string') {
      throw new McpTransportError(
        400,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Invalid Mcp-Protocol-Version header',
      );
    }
    if (!SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(rawVersion as McpProtocolVersion)) {
      throw new McpTransportError(
        400,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        `Unsupported Mcp-Protocol-Version: ${rawVersion}`,
      );
    }
    protocolVersion = rawVersion as McpProtocolVersion;
  }

  const rawSessionId = lookupHeader(headers, MCP_HEADER_SESSION_ID);
  let sessionId: string | undefined;
  if (rawSessionId !== undefined) {
    if (protocolVersion === MCP_PROTOCOL_VERSION_2026) {
      throw new McpTransportError(
        400,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Mcp-Session-Id is not permitted on stateless 2026-07-28 transport',
      );
    }
    if (typeof rawSessionId !== 'string' || !SAFE_SESSION_ID_REGEX.test(rawSessionId)) {
      throw new McpTransportError(
        400,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Invalid Mcp-Session-Id header format',
      );
    }
    sessionId = rawSessionId;
  }

  return { protocolVersion, sessionId };
}

function validateContentType(headers: RawHttpHeaders, required = false): void {
  const raw = lookupHeader(headers, 'content-type');
  if (raw === undefined) {
    if (required) {
      throw new McpTransportError(
        415,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Unsupported Media Type: Content-Type must be application/json',
      );
    }
    return;
  }
  if (Array.isArray(raw) || typeof raw !== 'string') {
    throw new McpTransportError(
      415,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Unsupported Media Type: invalid Content-Type header',
    );
  }
  const mediaType = raw.split(';', 1)[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new McpTransportError(
      415,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Unsupported Media Type: Content-Type must be application/json',
    );
  }
}

interface ParsedNotification {
  kind: 'notification';
  method: string;
  params?: Record<string, unknown> | unknown[];
}

interface ParsedRequest {
  kind: 'request';
  id: string | number;
  method: string;
  params?: Record<string, unknown> | unknown[];
}

function parseJsonRpcEnvelope(body: unknown): ParsedNotification | ParsedRequest {
  if (Array.isArray(body)) {
    throw new McpTransportError(
      400,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Invalid Request: JSON-RPC batch arrays are not supported',
    );
  }

  if (!isPlainObject(body)) {
    throw new McpTransportError(
      400,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Invalid Request: payload must be a single JSON-RPC 2.0 object',
    );
  }

  if (body.jsonrpc !== JSON_RPC_VERSION) {
    throw new McpTransportError(
      400,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Invalid Request: jsonrpc must be "2.0"',
    );
  }

  if (typeof body.method !== 'string' || body.method.trim().length === 0) {
    throw new McpTransportError(
      400,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Invalid Request: method must be a non-empty string',
    );
  }

  let params: Record<string, unknown> | unknown[] | undefined;
  if (Object.prototype.hasOwnProperty.call(body, 'params') && body.params !== undefined) {
    if (!isPlainObject(body.params) && !Array.isArray(body.params)) {
      throw new McpTransportError(
        400,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Invalid Request: params must be an object or array',
      );
    }
    params = body.params;
  }

  const hasId = Object.prototype.hasOwnProperty.call(body, 'id');
  if (!hasId) {
    return { kind: 'notification', method: body.method, params };
  }

  const id = body.id;
  const isValidStringId = typeof id === 'string';
  const isValidNumberId = typeof id === 'number' && Number.isFinite(id);
  if (!isValidStringId && !isValidNumberId) {
    throw new McpTransportError(
      400,
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      'Invalid Request: id must be a string or finite number when present',
    );
  }

  return { kind: 'request', id, method: body.method, params };
}

function buildErrorResult(
  status: number,
  code: number,
  message: string,
  id: string | number | null,
  protocolVersion: McpProtocolVersion,
  extraHeaders: Record<string, string> = {},
): McpHttpResult {
  return {
    status,
    headers: { 'Mcp-Protocol-Version': protocolVersion, ...extraHeaders },
    body: {
      jsonrpc: JSON_RPC_VERSION,
      id,
      error: { code, message },
    },
    kind: 'error',
    protocolVersion,
  };
}

/**
 * Validates and dispatches a single MCP Streamable HTTP POST request.
 * Supports:
 *   - `server/discover` (stateless 2026-07-28 capability discovery)
 *   - `initialize` (2025-06-18 backward-compatible handshake)
 *   - `tools/list` and `tools/call`
 *   - `ping`
 *   - JSON-RPC notifications -> HTTP 202 Accepted (empty body)
 */
export async function handleMcpStatelessPost(
  request: McpPostRequestInput,
  options: McpHeaderValidationOptions,
  handlers: McpStatelessHandlers,
): Promise<McpHttpResult> {
  const defaultVersion = options.defaultProtocolVersion ?? MCP_PROTOCOL_VERSION_2026;
  let protocolVersion: McpProtocolVersion = defaultVersion;

  try {
    if (request.httpMethod !== undefined && request.httpMethod.toUpperCase() !== 'POST') {
      throw new McpTransportError(
        405,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Method Not Allowed: MCP stateless transport requires HTTP POST',
        { Allow: 'POST' },
      );
    }

    const origin = validateMcpOrigin(
      request.headers,
      options.allowedOrigins,
      options.requireOrigin ?? false,
    );

    const validatedHeaders = validateMcpProtocolHeaders(request.headers, {
      requireProtocolVersionHeader: options.requireProtocolVersionHeader,
      defaultProtocolVersion: defaultVersion,
      extraAllowedMcpHeaders: options.extraAllowedMcpHeaders,
    });
    protocolVersion = validatedHeaders.protocolVersion;

    validateContentType(request.headers, options.requireJsonContentType ?? false);

    const message = parseJsonRpcEnvelope(request.body);
    if (message.kind === 'notification') {
      return {
        status: 202,
        headers: { 'Mcp-Protocol-Version': protocolVersion },
        body: undefined,
        kind: 'notification',
        protocolVersion,
        method: message.method,
      };
    }

    const ctx: McpRequestContext = {
      protocolVersion,
      origin,
      sessionId: validatedHeaders.sessionId,
      method: message.method,
    };

    const capabilities: McpServerCapabilities = handlers.capabilities ?? {
      tools: { listChanged: false },
    };

    const respondOk = (result: unknown): McpHttpResult => ({
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Protocol-Version': protocolVersion,
      },
      body: {
        jsonrpc: JSON_RPC_VERSION,
        id: message.id,
        result,
      },
      kind: 'response',
      protocolVersion,
      method: message.method,
    });

    switch (message.method) {
      case 'server/discover':
        return respondOk({
          protocolVersion: MCP_PROTOCOL_VERSION_2026,
          supportedProtocolVersions: [...SUPPORTED_MCP_PROTOCOL_VERSIONS],
          serverInfo: handlers.serverInfo,
          capabilities,
          transport: {
            type: 'streamable-http',
            stateless: true,
            sessionRequired: false,
            initializeRequired: false,
            batchingSupported: false,
          },
        });

      case 'initialize': {
        const params = isPlainObject(message.params) ? message.params : undefined;
        const requested = params?.protocolVersion;
        if (typeof requested !== 'string' || requested.trim().length === 0) {
          return buildErrorResult(
            200,
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            'Invalid params: initialize requires protocolVersion string',
            message.id,
            protocolVersion,
          );
        }
        const negotiated: McpProtocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(
          requested as McpProtocolVersion,
        )
          ? (requested as McpProtocolVersion)
          : MCP_PROTOCOL_VERSION_2025;
        return {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Mcp-Protocol-Version': negotiated,
          },
          body: {
            jsonrpc: JSON_RPC_VERSION,
            id: message.id,
            result: {
              protocolVersion: negotiated,
              serverInfo: handlers.serverInfo,
              capabilities,
            },
          },
          kind: 'response',
          protocolVersion: negotiated,
          method: message.method,
        };
      }

      case 'tools/list': {
        const tools = handlers.listTools ? await handlers.listTools(ctx) : [];
        return respondOk({ tools });
      }

      case 'tools/call': {
        if (!handlers.callTool) {
          return buildErrorResult(
            200,
            JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
            'Method not found: tools/call handler is not configured',
            message.id,
            protocolVersion,
          );
        }
        if (!isPlainObject(message.params)) {
          return buildErrorResult(
            200,
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            'Invalid params: tools/call requires an object payload',
            message.id,
            protocolVersion,
          );
        }
        const toolName = message.params.name;
        if (typeof toolName !== 'string' || toolName.trim().length === 0) {
          return buildErrorResult(
            200,
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            'Invalid params: tool name must be a non-empty string',
            message.id,
            protocolVersion,
          );
        }
        const rawArgs = message.params.arguments;
        if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
          return buildErrorResult(
            200,
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            'Invalid params: arguments must be an object',
            message.id,
            protocolVersion,
          );
        }
        const toolResult = await handlers.callTool(toolName, rawArgs ?? {}, ctx);
        return respondOk(toolResult);
      }

      case 'ping':
        return respondOk({});

      default:
        return buildErrorResult(
          200,
          JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
          `Method not found: ${message.method}`,
          message.id,
          protocolVersion,
        );
    }
  } catch (err) {
    if (err instanceof McpTransportError) {
      return buildErrorResult(
        err.status,
        err.rpcCode,
        err.message,
        null,
        protocolVersion,
        err.responseHeaders,
      );
    }
    throw err;
  }
}
