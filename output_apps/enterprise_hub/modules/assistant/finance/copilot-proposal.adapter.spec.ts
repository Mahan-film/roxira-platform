import * as crypto from 'crypto';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { AccessRequest } from '../../access/access-context';
import { AccessAction, AccessModule, permissionOf } from '../../access/catalogue';
import {
  InMemoryNonceReplayStore,
  canonicalJsonRfc8785,
  createSignedCopilotProposal,
  recalculateProposalLines,
  verifySignedCopilotProposal,
} from './copilot-proposal.adapter';

function makeReq(tenantId: string, module: AccessModule, allowed = true): AccessRequest {
  const perms = new Set<string>(allowed ? [permissionOf(module, AccessAction.READ)] : []);
  return {
    user: { id: 'u-1', tenantId },
    access: {
      userId: 'u-1',
      tenantId,
      membershipId: 'm-1',
      roleKey: 'accountant',
      permissions: perms,
      entitledModules: new Set([module]),
      branchId: null,
      branchScoped: false,
      require2fa: false,
    },
  } as unknown as AccessRequest;
}

describe('Zero-trust copilot proposal adapter (R42/R45)', () => {
  const secret = crypto.randomBytes(32).toString('hex');

  it('canonicalJsonRfc8785 produces deterministic key-sorted output and exact bigint strings', () => {
    const a = canonicalJsonRfc8785({ z: 1, a: { d: 900719925474099312n, b: 'ok', u: undefined } });
    const b = canonicalJsonRfc8785({ a: { b: 'ok', d: 900719925474099312n }, z: 1 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"b":"ok","d":900719925474099312},"z":1}');
  });

  it('recalculates BIGINT minor totals from line items without float precision loss', () => {
    const out = recalculateProposalLines([
      { description: 'Line 1', baseAmount: 900719925474099300n, vatAmount: 12n },
      { description: 'Line 2', baseAmount: '100.50', vatAmount: '10.05' },
    ]);
    expect(out.totalBaseMinor).toBe('900719925474109350');
    expect(out.totalVatMinor).toBe('1017');
    expect(out.grandTotalMinor).toBe('900719925474110367');
  });

  it('signs, verifies once, rejects tampered payload (403) and rejects nonce replay (409)', async () => {
    const req = makeReq('t-1', AccessModule.TAX, true);
    const store = new InMemoryNonceReplayStore();
    const signed = createSignedCopilotProposal(
      req,
      {
        module: AccessModule.TAX,
        tool: 'get_vat_summary',
        lines: [{ description: 'VAT', baseAmount: '1000.00', vatAmount: '100.00' }],
        nowMs: 1_000_000,
      },
      secret,
    );

    const verified = await verifySignedCopilotProposal(req, signed, secret, store, 1_000_500);
    expect(verified.grandTotalMinor).toBe('110000');

    await expect(
      verifySignedCopilotProposal(req, signed, secret, store, 1_000_600),
    ).rejects.toThrow(ConflictException);

    const tampered = { ...signed, nonce: 'fresh-nonce', grandTotalMinor: '999' };
    await expect(
      verifySignedCopilotProposal(req, tampered, secret, store, 1_000_600),
    ).rejects.toThrow(ForbiddenException);
  });

  it('enforces module READ RBAC permission (403)', async () => {
    const deniedReq = makeReq('t-1', AccessModule.TAX, false);
    expect(() =>
      createSignedCopilotProposal(
        deniedReq,
        {
          module: AccessModule.TAX,
          tool: 'get_vat_summary',
          lines: [{ description: 'VAT', baseAmount: '100.00', vatAmount: '10.00' }],
        },
        secret,
      ),
    ).toThrow(ForbiddenException);
  });
});
