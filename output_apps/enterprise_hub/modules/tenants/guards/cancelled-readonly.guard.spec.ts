import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AccessGuard } from '../../access/access.guard';
import { CancelledReadonlyGuard } from './cancelled-readonly.guard';
import { TenantStatus } from '../enums/tenant-status.enum';
import { TenantsRepository } from '../repositories/tenants.repository';

describe('CancelledReadonlyGuard', () => {
  let guard: CancelledReadonlyGuard;
  let reflector: Reflector;
  let mockTenantsRepo: Partial<TenantsRepository>;

  const TENANT_ID = '00000000-0000-0000-0000-000000000001';

  beforeEach(() => {
    reflector = new Reflector();
    mockTenantsRepo = {
      findById: jest.fn(),
    };
    guard = new CancelledReadonlyGuard(reflector, mockTenantsRepo as TenantsRepository);
  });

  const createContext = (method: string, user?: { tenantId?: string }, allowCancellation = false): ExecutionContext => {
    jest.spyOn(reflector, 'getAllAndOverride').mockImplementation((key: any) => {
      if (key === 'allow_during_cancellation') return allowCancellation;
      if (key === 'isPublic') return false;
      return undefined;
    });

    return {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({
        getRequest: () => ({
          method,
          user: user ?? { tenantId: TENANT_ID },
        }),
      }),
    } as unknown as ExecutionContext;
  };

  it('allows mutating requests for ACTIVE tenants', async () => {
    (mockTenantsRepo.findById as jest.Mock).mockResolvedValue({
      id: TENANT_ID,
      status: TenantStatus.ACTIVE,
    });

    const ctx = createContext('POST');
    const allowed = await guard.canActivate(ctx);
    expect(allowed).toBe(true);
  });

  it('allows safe read requests (GET) for CANCELLED_READONLY tenants', async () => {
    (mockTenantsRepo.findById as jest.Mock).mockResolvedValue({
      id: TENANT_ID,
      status: TenantStatus.CANCELLED_READONLY,
      deleteAfter: new Date('2026-12-31'),
    });

    const ctx = createContext('GET');
    const allowed = await guard.canActivate(ctx);
    expect(allowed).toBe(true);
  });

  it('blocks mutating write requests (POST, PUT, DELETE) for CANCELLED_READONLY tenants', async () => {
    (mockTenantsRepo.findById as jest.Mock).mockResolvedValue({
      id: TENANT_ID,
      status: TenantStatus.CANCELLED_READONLY,
      deleteAfter: new Date('2026-12-31'),
    });

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const ctx = createContext(method);
      await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
    }
  });

  it('allows mutating requests for CANCELLED_READONLY tenants if decorated with @AllowDuringCancellation', async () => {
    (mockTenantsRepo.findById as jest.Mock).mockResolvedValue({
      id: TENANT_ID,
      status: TenantStatus.CANCELLED_READONLY,
      deleteAfter: new Date('2026-12-31'),
    });

    const ctx = createContext('POST', { tenantId: TENANT_ID }, true);
    const allowed = await guard.canActivate(ctx);
    expect(allowed).toBe(true);
  });

  it('blocks all requests for PURGED tenants', async () => {
    (mockTenantsRepo.findById as jest.Mock).mockResolvedValue({
      id: TENANT_ID,
      status: TenantStatus.PURGED,
    });

    const ctx = createContext('GET');
    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });

  it('fails closed and blocks requests if tenant status is missing or null', async () => {
    (mockTenantsRepo.findById as jest.Mock).mockResolvedValue({
      id: TENANT_ID,
      status: null,
    });

    const ctx = createContext('GET');
    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });

  it('AccessGuard fails closed when resolved AccessContext omits tenantStatus', async () => {
    const accessReflector = new Reflector();
    jest.spyOn(accessReflector, 'getAllAndOverride').mockImplementation((key: any) => {
      if (key === 'access:module') return 'members';
      return undefined;
    });
    const accessGuard = new AccessGuard(
      accessReflector,
      {
        isSessionActive: jest.fn().mockResolvedValue(true),
        resolve: jest.fn().mockResolvedValue({
          userId: 'u1',
          tenantId: TENANT_ID,
          membershipId: 'm1',
          roleKey: 'owner',
          permissions: new Set(['members:read']),
          entitledModules: new Set(['members']),
          branchId: null,
          branchScoped: false,
          require2fa: false,
        }),
      } as never,
      { assertAllowed: jest.fn().mockResolvedValue(undefined) } as never,
    );
    const ctx = {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'POST',
          url: '/tenants/me/settings',
          user: { sub: 'u1', tenantId: TENANT_ID, sid: 's1' },
        }),
      }),
    } as unknown as ExecutionContext;
    await expect(accessGuard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });
});
