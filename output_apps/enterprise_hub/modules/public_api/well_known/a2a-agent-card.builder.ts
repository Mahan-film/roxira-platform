/**
 * A2A v1.0.0 Agent Card Builder & Verifier (`/.well-known/agent-card.json`).
 *
 * Spec & license attribution (R47 Stage-2):
 *   A2A v1.0.0 (`a2a.proto`, Apache-2.0) requires 8 top-level fields on
 *   `/.well-known/agent-card.json` and supports detached RFC 7515 JWS signatures
 *   over RFC 8785 JCS canonicalized JSON.
 *
 * Security invariants:
 *   - Reuses `canonicalJsonRfc8785` from `copilot-proposal.adapter.ts`.
 *   - Fails closed on missing required fields, duplicate skill IDs, missing keys,
 *     missing signatures, or algorithm mismatch (prevents `alg: none` / confusion).
 *   - Uses constant-time comparison (`crypto.timingSafeEqual`) for HS256 MACs.
 */

import * as crypto from 'node:crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { canonicalJsonRfc8785 } from '../../assistant/finance/copilot-proposal.adapter';

export const A2A_AGENT_CARD_WELL_KNOWN_PATH = '/.well-known/agent-card.json' as const;

export const A2A_REQUIRED_FIELDS = [
  'name',
  'description',
  'url',
  'version',
  'capabilities',
  'defaultInputModes',
  'defaultOutputModes',
  'skills',
] as const;

export type A2ARequiredField = (typeof A2A_REQUIRED_FIELDS)[number];
export type A2ASigningAlgorithm = 'HS256' | 'EdDSA';

export interface A2AAgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  stateTransitionHistory?: boolean;
  extensions?: ReadonlyArray<{ uri: string; description?: string; required?: boolean }>;
}

export interface A2AAgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
  security?: Array<Record<string, string[]>>;
}

export interface A2AAgentProvider {
  organization: string;
  url: string;
}

export interface A2AJwsProtectedHeader {
  alg: A2ASigningAlgorithm;
  typ: 'JOSE';
  kid?: string;
  jcs: 'RFC8785';
}

export interface A2AAgentCardSignature {
  protected: string;
  signature: string;
  header?: Record<string, unknown>;
}

export interface A2AAgentCard {
  name: string;
  description: string;
  url: string;
  version: string;
  capabilities: A2AAgentCapabilities;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: A2AAgentSkill[];
  protocolVersion?: string;
  provider?: A2AAgentProvider;
  documentationUrl?: string;
  supportsAuthenticatedExtendedCard?: boolean;
  securitySchemes?: Record<string, Record<string, unknown>>;
  security?: Array<Record<string, string[]>>;
  signatures?: A2AAgentCardSignature[];
}

export interface A2ACardBuildOptions {
  allowInsecureLoopback?: boolean;
}

export interface A2ASignOptions {
  algorithm: A2ASigningAlgorithm;
  /** Shared secret (Buffer/UTF-8 string) for HS256, or PEM private key / KeyObject for EdDSA. */
  key: string | Buffer | crypto.KeyObject;
  kid?: string;
}

export interface A2AVerifyOptions {
  expectedAlgorithm: A2ASigningAlgorithm;
  /** Shared secret (Buffer/UTF-8 string) for HS256, or PEM public key / KeyObject for EdDSA. */
  key: string | Buffer | crypto.KeyObject;
  expectedKid?: string;
}

export interface A2AVerifyResult {
  valid: boolean;
  reason?: string;
  kid?: string;
  algorithm?: A2ASigningAlgorithm;
}

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateCardUrl(raw: unknown, label: string, allowInsecureLoopback = false): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw !== raw.trim() || CONTROL_CHAR_REGEX.test(raw)) {
    throw new BadRequestException(`${label} must be a non-empty URL string`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new BadRequestException(`${label} must be a valid absolute URL`);
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopback =
    allowInsecureLoopback &&
    parsed.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopback) {
    throw new BadRequestException(`${label} must use the https scheme`);
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    throw new BadRequestException(`${label} must not contain credentials or fragments`);
  }
  return raw;
}

function assertNonEmptyString(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0 || CONTROL_CHAR_REGEX.test(raw)) {
    throw new BadRequestException(`${label} must be a non-empty string`);
  }
  return raw.trim();
}

function assertNonEmptyStringArray(raw: unknown, label: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new BadRequestException(`${label} must be a non-empty string array`);
  }
  return raw.map((item, idx) => assertNonEmptyString(item, `${label}[${idx}]`));
}

/**
 * Validates a candidate object against the 8 required A2A v1.0.0 Agent Card fields.
 */
export function validateA2AAgentCard(
  candidate: unknown,
  options: A2ACardBuildOptions = {},
): { valid: true; card: A2AAgentCard } | { valid: false; errors: string[] } {
  if (!isPlainObject(candidate)) {
    return { valid: false, errors: ['Agent Card must be a JSON object'] };
  }

  const errors: string[] = [];
  for (const field of A2A_REQUIRED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(candidate, field) || candidate[field] === undefined) {
      errors.push(`Missing required A2A v1.0.0 field: ${field}`);
    }
  }
  if (errors.length > 0) {
    return { valid: false, errors };
  }

  try {
    const name = assertNonEmptyString(candidate.name, 'name');
    const description = assertNonEmptyString(candidate.description, 'description');
    const url = validateCardUrl(candidate.url, 'url', options.allowInsecureLoopback);
    const version = assertNonEmptyString(candidate.version, 'version');

    if (!isPlainObject(candidate.capabilities)) {
      throw new BadRequestException('capabilities must be an object');
    }
    const defaultInputModes = assertNonEmptyStringArray(
      candidate.defaultInputModes,
      'defaultInputModes',
    );
    const defaultOutputModes = assertNonEmptyStringArray(
      candidate.defaultOutputModes,
      'defaultOutputModes',
    );

    if (!Array.isArray(candidate.skills) || candidate.skills.length === 0) {
      throw new BadRequestException('skills must be a non-empty array');
    }
    const seenSkillIds = new Set<string>();
    const skills: A2AAgentSkill[] = candidate.skills.map((rawSkill, idx) => {
      if (!isPlainObject(rawSkill)) {
        throw new BadRequestException(`skills[${idx}] must be an object`);
      }
      const id = assertNonEmptyString(rawSkill.id, `skills[${idx}].id`);
      if (seenSkillIds.has(id)) {
        throw new BadRequestException(`Duplicate skill id: ${id}`);
      }
      seenSkillIds.add(id);
      const skillName = assertNonEmptyString(rawSkill.name, `skills[${idx}].name`);
      const skillDescription = assertNonEmptyString(
        rawSkill.description,
        `skills[${idx}].description`,
      );
      if (!Array.isArray(rawSkill.tags)) {
        throw new BadRequestException(`skills[${idx}].tags must be a string array`);
      }
      const tags = rawSkill.tags.map((tag, tIdx) =>
        assertNonEmptyString(tag, `skills[${idx}].tags[${tIdx}]`),
      );
      const skill: A2AAgentSkill = { id, name: skillName, description: skillDescription, tags };
      if (rawSkill.examples !== undefined) {
        skill.examples = assertNonEmptyStringArray(rawSkill.examples, `skills[${idx}].examples`);
      }
      if (rawSkill.inputModes !== undefined) {
        skill.inputModes = assertNonEmptyStringArray(
          rawSkill.inputModes,
          `skills[${idx}].inputModes`,
        );
      }
      if (rawSkill.outputModes !== undefined) {
        skill.outputModes = assertNonEmptyStringArray(
          rawSkill.outputModes,
          `skills[${idx}].outputModes`,
        );
      }
      if (rawSkill.security !== undefined) {
        if (!Array.isArray(rawSkill.security)) {
          throw new BadRequestException(`skills[${idx}].security must be an array`);
        }
        skill.security = rawSkill.security as Array<Record<string, string[]>>;
      }
      return skill;
    });

    const card: A2AAgentCard = {
      name,
      description,
      url,
      version,
      capabilities: candidate.capabilities as A2AAgentCapabilities,
      defaultInputModes,
      defaultOutputModes,
      skills,
    };

    if (candidate.protocolVersion !== undefined) {
      card.protocolVersion = assertNonEmptyString(candidate.protocolVersion, 'protocolVersion');
    }
    if (candidate.provider !== undefined) {
      if (!isPlainObject(candidate.provider)) {
        throw new BadRequestException('provider must be an object');
      }
      card.provider = {
        organization: assertNonEmptyString(candidate.provider.organization, 'provider.organization'),
        url: validateCardUrl(candidate.provider.url, 'provider.url', options.allowInsecureLoopback),
      };
    }
    if (candidate.documentationUrl !== undefined) {
      card.documentationUrl = validateCardUrl(
        candidate.documentationUrl,
        'documentationUrl',
        options.allowInsecureLoopback,
      );
    }
    if (candidate.supportsAuthenticatedExtendedCard !== undefined) {
      if (typeof candidate.supportsAuthenticatedExtendedCard !== 'boolean') {
        throw new BadRequestException('supportsAuthenticatedExtendedCard must be a boolean');
      }
      card.supportsAuthenticatedExtendedCard = candidate.supportsAuthenticatedExtendedCard;
    }
    if (candidate.securitySchemes !== undefined) {
      if (!isPlainObject(candidate.securitySchemes)) {
        throw new BadRequestException('securitySchemes must be an object');
      }
      card.securitySchemes = candidate.securitySchemes as Record<string, Record<string, unknown>>;
    }
    if (candidate.security !== undefined) {
      if (!Array.isArray(candidate.security)) {
        throw new BadRequestException('security must be an array');
      }
      card.security = candidate.security as Array<Record<string, string[]>>;
    }
    if (candidate.signatures !== undefined) {
      if (!Array.isArray(candidate.signatures)) {
        throw new BadRequestException('signatures must be an array');
      }
      card.signatures = candidate.signatures as A2AAgentCardSignature[];
    }

    return { valid: true, card };
  } catch (err) {
    if (err instanceof BadRequestException) {
      return { valid: false, errors: [err.message] };
    }
    throw err;
  }
}

/**
 * Builds and validates an A2A v1.0.0 Agent Card containing all 8 required fields.
 */
export function buildA2AAgentCard(
  input: Omit<A2AAgentCard, 'signatures'>,
  options: A2ACardBuildOptions = {},
): A2AAgentCard {
  const result = validateA2AAgentCard(
    { ...input, protocolVersion: input.protocolVersion ?? '1.0.0' },
    options,
  );
  if (!result.valid) {
    throw new BadRequestException({
      error: 'invalid_a2a_agent_card',
      details: result.errors,
    });
  }
  return result.card;
}

function assertFiniteNumbersRecursive(value: unknown): void {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new BadRequestException('Non-finite numbers are prohibited in RFC 8785 JCS');
  }
  if (Array.isArray(value)) {
    for (const item of value) assertFiniteNumbersRecursive(item);
    return;
  }
  if (isPlainObject(value)) {
    for (const v of Object.values(value)) assertFiniteNumbersRecursive(v);
  }
}

/**
 * Deterministic RFC 8785 JCS canonical JSON serialization for an unsigned A2A Agent Card.
 * Strips the detached `signatures` field before serializing.
 */
export function serializeA2ACardCanonicalJcs(card: A2AAgentCard): string {
  const { signatures: _ignored, ...unsigned } = card;
  assertFiniteNumbersRecursive(unsigned);
  return canonicalJsonRfc8785(unsigned);
}

function toBase64Url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function assertNonEmptyKey(key: string | Buffer | crypto.KeyObject | undefined): void {
  if (!key) {
    throw new ForbiddenException('Missing A2A card signing/verification key');
  }
  if (typeof key === 'string' && key.length === 0) {
    throw new ForbiddenException('Missing A2A card signing/verification key');
  }
  if (Buffer.isBuffer(key) && key.length === 0) {
    throw new ForbiddenException('Missing A2A card signing/verification key');
  }
}

function computeSigningInput(protectedB64: string, canonicalJson: string): Buffer {
  const payloadB64 = toBase64Url(canonicalJson);
  return Buffer.from(`${protectedB64}.${payloadB64}`, 'ascii');
}

/**
 * Produces a detached RFC 7515 JWS-style signature over the RFC 8785 JCS canonical
 * representation of the Agent Card (excluding `signatures`).
 * Supports `HS256` (HMAC-SHA256) and `EdDSA` (Ed25519) using `node:crypto`.
 */
export function signA2AAgentCard(card: A2AAgentCard, options: A2ASignOptions): A2AAgentCard {
  assertNonEmptyKey(options.key);
  const protectedHeader: A2AJwsProtectedHeader = {
    alg: options.algorithm,
    typ: 'JOSE',
    jcs: 'RFC8785',
    ...(options.kid ? { kid: options.kid } : {}),
  };
  const protectedB64 = toBase64Url(canonicalJsonRfc8785(protectedHeader));
  const canonicalPayload = serializeA2ACardCanonicalJcs(card);
  const signingInput = computeSigningInput(protectedB64, canonicalPayload);

  let signatureBytes: Buffer;
  if (options.algorithm === 'HS256') {
    signatureBytes = crypto
      .createHmac('sha256', options.key as crypto.BinaryLike | crypto.KeyObject)
      .update(signingInput)
      .digest();
  } else if (options.algorithm === 'EdDSA') {
    signatureBytes = crypto.sign(null, signingInput, options.key as crypto.KeyLike);
  } else {
    throw new BadRequestException(`Unsupported signing algorithm: ${String(options.algorithm)}`);
  }

  const entry: A2AAgentCardSignature = {
    protected: protectedB64,
    signature: toBase64Url(signatureBytes),
    ...(options.kid ? { header: { kid: options.kid } } : {}),
  };

  return {
    ...card,
    signatures: [...(card.signatures ?? []), entry],
  };
}

/**
 * Verifies detached RFC 7515 JWS / RFC 8785 JCS signature(s) on an A2A Agent Card.
 * Fails closed on missing key, missing signatures, algorithm mismatch, kid mismatch,
 * malformed base64url headers, or any payload tampering.
 */
export function verifyA2AAgentCardSignature(
  card: A2AAgentCard,
  options: A2AVerifyOptions,
): A2AVerifyResult {
  try {
    assertNonEmptyKey(options.key);
  } catch {
    return { valid: false, reason: 'missing_verification_key' };
  }

  if (!Array.isArray(card.signatures) || card.signatures.length === 0) {
    return { valid: false, reason: 'missing_signatures' };
  }

  let canonicalPayload: string;
  try {
    canonicalPayload = serializeA2ACardCanonicalJcs(card);
  } catch {
    return { valid: false, reason: 'invalid_canonical_payload' };
  }

  let lastReason = 'signature_verification_failed';

  for (const sigEntry of card.signatures) {
    if (!isPlainObject(sigEntry) || typeof sigEntry.protected !== 'string' || typeof sigEntry.signature !== 'string') {
      lastReason = 'malformed_signature_entry';
      continue;
    }

    let decodedHeader: unknown;
    try {
      const headerJson = Buffer.from(sigEntry.protected, 'base64url').toString('utf8');
      decodedHeader = JSON.parse(headerJson);
    } catch {
      lastReason = 'malformed_protected_header';
      continue;
    }

    if (!isPlainObject(decodedHeader)) {
      lastReason = 'malformed_protected_header';
      continue;
    }

    if (decodedHeader.alg !== options.expectedAlgorithm) {
      lastReason = 'algorithm_mismatch';
      continue;
    }

    if (decodedHeader.jcs !== 'RFC8785' || decodedHeader.typ !== 'JOSE') {
      lastReason = 'invalid_protected_header_claims';
      continue;
    }

    const kid = typeof decodedHeader.kid === 'string' ? decodedHeader.kid : undefined;
    if (options.expectedKid !== undefined && kid !== options.expectedKid) {
      lastReason = 'kid_mismatch';
      continue;
    }

    const signingInput = computeSigningInput(sigEntry.protected, canonicalPayload);
    const actualSigBytes = Buffer.from(sigEntry.signature, 'base64url');
    if (actualSigBytes.length === 0) {
      lastReason = 'empty_signature';
      continue;
    }

    if (options.expectedAlgorithm === 'HS256') {
      const expectedSigBytes = crypto
        .createHmac('sha256', options.key as crypto.BinaryLike | crypto.KeyObject)
        .update(signingInput)
        .digest();
      if (
        actualSigBytes.length === expectedSigBytes.length &&
        crypto.timingSafeEqual(actualSigBytes, expectedSigBytes)
      ) {
        return { valid: true, kid, algorithm: 'HS256' };
      }
      lastReason = 'signature_mismatch';
    } else if (options.expectedAlgorithm === 'EdDSA') {
      try {
        const ok = crypto.verify(
          null,
          signingInput,
          options.key as crypto.KeyLike,
          actualSigBytes,
        );
        if (ok) {
          return { valid: true, kid, algorithm: 'EdDSA' };
        }
        lastReason = 'signature_mismatch';
      } catch {
        lastReason = 'signature_verification_error';
      }
    } else {
      lastReason = 'unsupported_algorithm';
    }
  }

  return { valid: false, reason: lastReason };
}
