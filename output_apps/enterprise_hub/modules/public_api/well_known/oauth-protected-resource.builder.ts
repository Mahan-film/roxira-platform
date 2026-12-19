/**
 * OAuth 2.0/2.1 Protected Resource Metadata Builder (RFC 9728 Section 3.3).
 *
 * Enforces finalized RFC 9728 §3.3 **exact-match** validation on canonical
 * `resource` URIs at `/.well-known/oauth-protected-resource`.
 *
 * Path-prefix matching (`rfc9728bis`) is a non-final draft and is explicitly rejected.
 */

import { BadRequestException, ForbiddenException } from '@nestjs/common';

export const OAUTH_PROTECTED_RESOURCE_WELL_KNOWN_PATH =
  '/.well-known/oauth-protected-resource' as const;

export type BearerMethod = 'header' | 'body' | 'query';

export interface OAuthProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers: readonly string[];
  readonly jwks_uri?: string;
  readonly scopes_supported?: readonly string[];
  readonly bearer_methods_supported: readonly BearerMethod[];
  readonly resource_signing_alg_values_supported?: readonly string[];
  readonly resource_name?: string;
  readonly resource_documentation?: string;
  readonly resource_policy_uri?: string;
  readonly resource_tos_uri?: string;
  readonly tls_client_certificate_bound_access_tokens?: boolean;
}

export interface BuildOAuthProtectedResourceInput {
  resource: string;
  authorizationServers: ReadonlyArray<string>;
  jwksUri?: string;
  scopesSupported?: ReadonlyArray<string>;
  bearerMethodsSupported?: ReadonlyArray<BearerMethod>;
  resourceSigningAlgValuesSupported?: ReadonlyArray<string>;
  resourceName?: string;
  resourceDocumentation?: string;
  resourcePolicyUri?: string;
  resourceTosUri?: string;
  tlsClientCertificateBoundAccessTokens?: boolean;
}

export interface UriValidationOptions {
  /** Only enable for local unit/integration tests using localhost / 127.0.0.1 / [::1]. */
  allowInsecureLoopback?: boolean;
}

export interface CanonicalResourceCheckResult {
  valid: boolean;
  reason?: string;
}

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const VALID_BEARER_METHODS = new Set<BearerMethod>(['header', 'body', 'query']);

function assertValidHttpsUri(
  rawUri: string,
  label: string,
  opts: UriValidationOptions & { forbidQuery?: boolean } = {},
): URL {
  if (typeof rawUri !== 'string' || rawUri.length === 0) {
    throw new BadRequestException(`${label} must be a non-empty URI string`);
  }
  if (rawUri !== rawUri.trim() || CONTROL_CHAR_REGEX.test(rawUri)) {
    throw new BadRequestException(`${label} must not contain leading/trailing whitespace or control characters`);
  }
  if (rawUri.includes('#')) {
    throw new BadRequestException(`${label} must not contain a fragment component`);
  }
  if (opts.forbidQuery && rawUri.includes('?')) {
    throw new BadRequestException(`${label} must not contain a query component`);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    throw new BadRequestException(`${label} is not a valid absolute URI`);
  }

  const isHttps = parsed.protocol === 'https:';
  const isAllowedLoopback =
    Boolean(opts.allowInsecureLoopback) &&
    parsed.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isAllowedLoopback) {
    throw new BadRequestException(`${label} must use the https scheme`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new BadRequestException(`${label} must not contain userinfo credentials`);
  }
  if (parsed.hash !== '') {
    throw new BadRequestException(`${label} must not contain a fragment component`);
  }
  if (opts.forbidQuery && parsed.search !== '') {
    throw new BadRequestException(`${label} must not contain a query component`);
  }

  // Reject ambiguous dot segments or duplicate slashes in raw path.
  const schemeEnd = rawUri.indexOf('://');
  const afterAuthority = rawUri.indexOf('/', schemeEnd + 3);
  if (afterAuthority >= 0) {
    const rawPath = rawUri.slice(afterAuthority);
    if (/(^|\/)\.\.?(\/|$)/.test(rawPath) || rawPath.includes('//')) {
      throw new BadRequestException(`${label} must use a normalized path without dot-segments or empty segments`);
    }
  }

  return parsed;
}

function dedupeTokenList(values: ReadonlyArray<string>, label: string): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string' || raw.length === 0 || /\s/.test(raw) || CONTROL_CHAR_REGEX.test(raw)) {
      throw new BadRequestException(`${label} entries must be non-empty tokens without whitespace`);
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return Object.freeze(out);
}

/**
 * Builds an immutable RFC 9728 `/.well-known/oauth-protected-resource` descriptor.
 * Fails closed on missing resource, empty authorization servers, non-HTTPS URIs,
 * query/fragment drift, or invalid bearer methods.
 */
export function buildOAuthProtectedResourceMetadata(
  input: BuildOAuthProtectedResourceInput,
  options: UriValidationOptions = {},
): OAuthProtectedResourceMetadata {
  assertValidHttpsUri(input.resource, 'resource', { ...options, forbidQuery: true });

  if (!Array.isArray(input.authorizationServers) || input.authorizationServers.length === 0) {
    throw new BadRequestException('authorizationServers must be a non-empty array');
  }
  const authorizationServers: string[] = [];
  const seenServers = new Set<string>();
  for (const issuer of input.authorizationServers) {
    assertValidHttpsUri(issuer, 'authorization_servers[]', { ...options, forbidQuery: true });
    if (!seenServers.has(issuer)) {
      seenServers.add(issuer);
      authorizationServers.push(issuer);
    }
  }

  if (input.jwksUri !== undefined) {
    assertValidHttpsUri(input.jwksUri, 'jwks_uri', { ...options, forbidQuery: true });
  }
  if (input.resourceDocumentation !== undefined) {
    assertValidHttpsUri(input.resourceDocumentation, 'resource_documentation', options);
  }
  if (input.resourcePolicyUri !== undefined) {
    assertValidHttpsUri(input.resourcePolicyUri, 'resource_policy_uri', options);
  }
  if (input.resourceTosUri !== undefined) {
    assertValidHttpsUri(input.resourceTosUri, 'resource_tos_uri', options);
  }

  const rawBearerMethods = input.bearerMethodsSupported ?? ['header'];
  if (rawBearerMethods.length === 0) {
    throw new BadRequestException('bearerMethodsSupported must not be empty when provided');
  }
  const bearerMethods: BearerMethod[] = [];
  for (const method of rawBearerMethods) {
    if (!VALID_BEARER_METHODS.has(method)) {
      throw new BadRequestException(`Unsupported bearer method: ${String(method)}`);
    }
    if (!bearerMethods.includes(method)) bearerMethods.push(method);
  }

  const metadata: {
    -readonly [K in keyof OAuthProtectedResourceMetadata]: OAuthProtectedResourceMetadata[K];
  } = {
    resource: input.resource,
    authorization_servers: Object.freeze(authorizationServers),
    bearer_methods_supported: Object.freeze(bearerMethods),
  };

  if (input.jwksUri !== undefined) metadata.jwks_uri = input.jwksUri;
  if (input.scopesSupported !== undefined) {
    metadata.scopes_supported = dedupeTokenList(input.scopesSupported, 'scopes_supported');
  }
  if (input.resourceSigningAlgValuesSupported !== undefined) {
    metadata.resource_signing_alg_values_supported = dedupeTokenList(
      input.resourceSigningAlgValuesSupported,
      'resource_signing_alg_values_supported',
    );
  }
  if (input.resourceName !== undefined) {
    if (typeof input.resourceName !== 'string' || input.resourceName.trim().length === 0) {
      throw new BadRequestException('resource_name must be a non-empty string');
    }
    metadata.resource_name = input.resourceName.trim();
  }
  if (input.resourceDocumentation !== undefined) {
    metadata.resource_documentation = input.resourceDocumentation;
  }
  if (input.resourcePolicyUri !== undefined) {
    metadata.resource_policy_uri = input.resourcePolicyUri;
  }
  if (input.resourceTosUri !== undefined) {
    metadata.resource_tos_uri = input.resourceTosUri;
  }
  if (input.tlsClientCertificateBoundAccessTokens !== undefined) {
    metadata.tls_client_certificate_bound_access_tokens =
      input.tlsClientCertificateBoundAccessTokens;
  }

  return Object.freeze(metadata);
}

/**
 * Pure RFC 9728 §3.3 exact-match check returning structured validity info.
 * Explicitly rejects path-prefix matching, trailing-slash drift, query drift,
 * fragment drift, default-port drift, and case drift.
 */
export function checkCanonicalResourceUri(
  expectedCanonicalUri: string,
  requestedResource: string,
  options: UriValidationOptions = {},
): CanonicalResourceCheckResult {
  try {
    assertValidHttpsUri(expectedCanonicalUri, 'expectedCanonicalUri', {
      ...options,
      forbidQuery: true,
    });
  } catch {
    return { valid: false, reason: 'invalid_expected_canonical_uri' };
  }

  if (typeof requestedResource !== 'string' || requestedResource.length === 0) {
    return { valid: false, reason: 'missing_requested_resource' };
  }
  if (requestedResource !== requestedResource.trim() || CONTROL_CHAR_REGEX.test(requestedResource)) {
    return { valid: false, reason: 'malformed_requested_resource' };
  }
  if (requestedResource.includes('#')) {
    return { valid: false, reason: 'fragment_not_allowed' };
  }
  if (requestedResource.includes('?')) {
    return { valid: false, reason: 'query_drift_rejected' };
  }

  try {
    assertValidHttpsUri(requestedResource, 'requestedResource', {
      ...options,
      forbidQuery: true,
    });
  } catch {
    return { valid: false, reason: 'invalid_requested_resource_uri' };
  }

  if (requestedResource === expectedCanonicalUri) {
    return { valid: true };
  }

  if (
    requestedResource.startsWith(expectedCanonicalUri) ||
    expectedCanonicalUri.startsWith(requestedResource)
  ) {
    return { valid: false, reason: 'prefix_match_rejected_rfc9728_s3_3' };
  }

  return { valid: false, reason: 'resource_uri_mismatch' };
}

/**
 * Enforces RFC 9728 Section 3.3 exact-match validation on `resource` URIs.
 * Throws `ForbiddenException` (403) on any mismatch, prefix, trailing-slash,
 * query, fragment, port, or scheme/case drift.
 */
export function validateCanonicalResourceUri(
  expectedCanonicalUri: string,
  requestedResource: string,
  options: UriValidationOptions = {},
): string {
  const check = checkCanonicalResourceUri(expectedCanonicalUri, requestedResource, options);
  if (!check.valid) {
    throw new ForbiddenException({
      error: 'invalid_resource_uri',
      reason: check.reason ?? 'resource_uri_mismatch',
      message: 'Requested resource URI does not exactly match canonical RFC 9728 §3.3 resource identifier',
    });
  }
  return expectedCanonicalUri;
}

/**
 * Computes the RFC 9728 Section 3.1 metadata URL by inserting
 * `/.well-known/oauth-protected-resource` between the origin and path.
 */
export function buildWellKnownResourceMetadataUrl(
  canonicalResourceUri: string,
  options: UriValidationOptions = {},
): string {
  const parsed = assertValidHttpsUri(canonicalResourceUri, 'resource', {
    ...options,
    forbidQuery: true,
  });
  const suffix = parsed.pathname === '/' ? '' : parsed.pathname;
  return `${parsed.origin}${OAUTH_PROTECTED_RESOURCE_WELL_KNOWN_PATH}${suffix}`;
}
