import 'reflect-metadata';
import { InternalServerErrorException } from '@nestjs/common';
import { AccountingService } from './services/accounting.service';
import { DimensionService } from './services/dimension.service';
import { DimensionRepository } from './repositories/dimension.repository';
import { AccountingModule } from './accounting.module';
import { AccountingRepository } from './repositories/accounting.repository';
import { CurrencyService } from '../currency/services/currency.service';
import { DimensionRuleViolationException } from './exceptions/ledger.exceptions';

type Enforce = (tenantId: string, lines: unknown[]) => Promise<void>;

function build(dimensions?: DimensionService, repo: Partial<AccountingRepository> = {}) {
  return new AccountingService(
    repo as AccountingRepository,
    {} as CurrencyService,
    undefined,
    undefined,
    dimensions,
  );
}

function enforce(service: AccountingService): Enforce {
  return (service as unknown as { enforceDimensionRules: Enforce }).enforceDimensionRules.bind(service);
}

describe('AccountingService dimension-rule wiring (T181)', () => {
  it('fails closed with a clear error when DimensionService is missing', async () => {
    const run = enforce(build(undefined));
    await expect(run('T1', [])).rejects.toBeInstanceOf(InternalServerErrorException);
    await expect(run('T1', [])).rejects.toThrow(/DimensionService is not wired/);
  });

  it('skips the account lookup only when the tenant has no active rules', async () => {
    const findAccountsByCodes = jest.fn();
    const dims = { hasActiveRules: jest.fn(async () => false), validateLineRules: jest.fn() };
    await enforce(build(dims as unknown as DimensionService, { findAccountsByCodes }))('T1', [{ accountCode: '1000' }]);
    expect(findAccountsByCodes).not.toHaveBeenCalled();
    expect(dims.validateLineRules).not.toHaveBeenCalled();
  });

  it('runs validateLineRules with account types and propagates a violation', async () => {
    const findAccountsByCodes = jest.fn(async () => [{ code: '5000', accountType: 'EXPENSE' }]);
    const violation = new DimensionRuleViolationException('rule x');
    const dims = {
      hasActiveRules: jest.fn(async () => true),
      validateLineRules: jest.fn(async () => {
        throw violation;
      }),
    };
    await expect(
      enforce(build(dims as unknown as DimensionService, { findAccountsByCodes } as never))('T1', [
        { accountCode: '5000' },
        { accountCode: '5000' },
      ]),
    ).rejects.toBe(violation);
    expect(findAccountsByCodes).toHaveBeenCalledWith('T1', ['5000'], undefined);
    const types = (dims.validateLineRules.mock.calls[0] as unknown[])[2] as Map<string, string>;
    expect(types.get('5000')).toBe('EXPENSE');
  });

  it('DimensionService.hasActiveRules ignores inactive rules', async () => {
    const listRules = jest.fn();
    const svc = new DimensionService({ listRules } as unknown as DimensionRepository);
    listRules.mockResolvedValueOnce([]);
    await expect(svc.hasActiveRules('T1')).resolves.toBe(false);
    listRules.mockResolvedValueOnce([{ active: false }]);
    await expect(svc.hasActiveRules('T1')).resolves.toBe(false);
    listRules.mockResolvedValueOnce([{ active: false }, { active: true }]);
    await expect(svc.hasActiveRules('T1')).resolves.toBe(true);
  });

  it('Nest DI treats the DimensionService constructor parameter as required and the module provides it', () => {
    const paramTypes = Reflect.getMetadata('design:paramtypes', AccountingService) as unknown[];
    expect(paramTypes[4]).toBe(DimensionService);
    const optional = (Reflect.getMetadata('optional:paramtypes', AccountingService) ?? []) as number[];
    expect(optional).not.toContain(4);
    const providers = Reflect.getMetadata('providers', AccountingModule) as unknown[];
    expect(providers).toContain(DimensionService);
  });
});
