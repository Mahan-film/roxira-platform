import * as crypto from 'crypto';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { AccessRequest, requireModulePermission } from '../../access/access-context';
import { AccessAction, AccessModule } from '../../access/catalogue';
import { minorToDecimal, toMinor } from '../../accounting/money';
import { requireTenantId } from '../../tenants/tenant-context';

export interface ProposalLineInput {
  description: string;
  baseAmount: string | bigint;
  vatAmount: string | bigint;
}

export interface SignedCopilotProposal {
  tenantId: string;
  module: AccessModule;
  tool: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  lines: Array<{ description: string; baseMinor: string; vatMinor: string; totalMinor: string }>;
  totalBaseMinor: string;
  totalVatMinor: string;
  grandTotalMinor: string;
  signature: string;
}

/** In-memory or Redis-backed nonce store rejecting replayed nonces per tenant (409). */
export interface NonceReplayStore {
  consume(tenantId: string, nonce: string, expiresAtMs: number, nowMs?: number): Promise<boolean>;
}

export class InMemoryNonceReplayStore implements NonceReplayStore {
  private readonly seen = new Map<string, number>();

  async consume(
    tenantId: string,
    nonce: string,
    expiresAtMs: number,
    nowMs = Date.now(),
  ): Promise<boolean> {
    for (const [k, exp] of this.seen) {
      if (exp <= nowMs) this.seen.delete(k);
    }
    const key = `${tenantId}:${nonce}`;
    if (this.seen.has(key)) return false;
    this.seen.set(key, expiresAtMs);
    return true;
  }
}

/** RFC 8785 JSON Canonicalization Scheme (sorted keys, exact bigint strings, no whitespace). */
export function canonicalJsonRfc8785(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'bigint') {
    return value.toString(10);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonRfc8785(item === undefined ? null : item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonRfc8785(obj[k])}`).join(',')}}`;
  }
  throw new BadRequestException('Unsupported value in canonical JSON');
}

function parseMinorField(raw: string | bigint, label: string): bigint {
  if (typeof raw === 'bigint') return raw;
  const trimmed = raw.trim();
  if (!/^-?\d+(\.\d{1,2})?$/.test(trimmed)) {
    throw new BadRequestException(`Invalid minor/decimal amount for ${label}`);
  }
  return toMinor(trimmed);
}

/** Zero-trust BIGINT recalculation: ignores any LLM-supplied totals and computes exact minor units. */
export function recalculateProposalLines(lines: ProposalLineInput[]): {
  lines: Array<{ description: string; baseMinor: string; vatMinor: string; totalMinor: string }>;
  totalBaseMinor: string;
  totalVatMinor: string;
  grandTotalMinor: string;
  totalBaseDecimal: string;
  totalVatDecimal: string;
} {
  let totalBase = 0n;
  let totalVat = 0n;
  const normalised = lines.map((line, idx) => {
    const base = parseMinorField(line.baseAmount, `lines[${idx}].baseAmount`);
    const vat = parseMinorField(line.vatAmount, `lines[${idx}].vatAmount`);
    totalBase += base;
    totalVat += vat;
    return {
      description: line.description,
      baseMinor: base.toString(10),
      vatMinor: vat.toString(10),
      totalMinor: (base + vat).toString(10),
    };
  });
  return {
    lines: normalised,
    totalBaseMinor: totalBase.toString(10),
    totalVatMinor: totalVat.toString(10),
    grandTotalMinor: (totalBase + totalVat).toString(10),
    totalBaseDecimal: minorToDecimal(totalBase),
    totalVatDecimal: minorToDecimal(totalVat),
  };
}

function hmacSign(unsigned: Omit<SignedCopilotProposal, 'signature'>, secret: string): string {
  if (!secret) throw new ForbiddenException('Missing copilot HMAC signing key');
  const canonical = canonicalJsonRfc8785(unsigned);
  return crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}

/** Create a read-only RBAC-checked, BIGINT-recalculated, HMAC-SHA256 signed copilot proposal. */
export function createSignedCopilotProposal(
  request: AccessRequest,
  input: {
    module: AccessModule;
    tool: string;
    lines: ProposalLineInput[];
    ttlMs?: number;
    nonce?: string;
    nowMs?: number;
  },
  secret: string,
): SignedCopilotProposal {
  requireModulePermission(request, input.module, AccessAction.READ);
  const tenantId = requireTenantId(request);
  const now = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? 5 * 60_000;
  const recalc = recalculateProposalLines(input.lines);
  const unsigned: Omit<SignedCopilotProposal, 'signature'> = {
    tenantId,
    module: input.module,
    tool: input.tool,
    nonce: input.nonce ?? crypto.randomBytes(16).toString('hex'),
    issuedAt: now,
    expiresAt: now + ttlMs,
    lines: recalc.lines,
    totalBaseMinor: recalc.totalBaseMinor,
    totalVatMinor: recalc.totalVatMinor,
    grandTotalMinor: recalc.grandTotalMinor,
  };
  return { ...unsigned, signature: hmacSign(unsigned, secret) };
}

/** Verify RBAC, HMAC-SHA256 canonical signature (403), expiry (403), and single-use nonce (409). */
export async function verifySignedCopilotProposal(
  request: AccessRequest,
  proposal: SignedCopilotProposal,
  secret: string,
  nonceStore: NonceReplayStore,
  nowMs = Date.now(),
): Promise<SignedCopilotProposal> {
  requireModulePermission(request, proposal.module, AccessAction.READ);
  const tenantId = requireTenantId(request);
  if (tenantId !== proposal.tenantId) {
    throw new ForbiddenException('Tenant mismatch on copilot proposal');
  }
  if (proposal.expiresAt <= nowMs) {
    throw new ForbiddenException('Copilot proposal expired');
  }
  const { signature, ...unsigned } = proposal;
  const expected = hmacSign(unsigned, secret);
  const gotBuf = Buffer.from(signature ?? '', 'hex');
  const expBuf = Buffer.from(expected, 'hex');
  if (gotBuf.length !== expBuf.length || !crypto.timingSafeEqual(gotBuf, expBuf)) {
    throw new ForbiddenException('Invalid copilot proposal HMAC signature');
  }
  const fresh = await nonceStore.consume(tenantId, proposal.nonce, proposal.expiresAt, nowMs);
  if (!fresh) {
    throw new ConflictException('Replayed copilot proposal nonce');
  }
  return proposal;
}
