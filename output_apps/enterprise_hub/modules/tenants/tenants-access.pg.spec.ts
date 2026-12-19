import 'reflect-metadata';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
} from '../../test/support/test-pg';
import { AuthenticatedRequest } from '../auth/guards/jwt-auth.guard';
import { TenantsController } from './controllers/tenants.controller';
import { TenantEntity } from './entities/tenant.entity';
import { TenantRole } from './enums/tenant-role.enum';
import { TenantsRepository } from './repositories/tenants.repository';
import { TenantCancellationService } from './services/tenant-cancellation.service';
import { TenantsService } from './services/tenants.service';

const MISSING_TENANT_ID = '99999999-9999-4999-8999-999999999999';

describePg('TenantsRepository & TenantsController strict access under roxira_app', () => {
  let testDb: TestDatabaseContext;
  let repo: TenantsRepository;
  let service: TenantsService;
  let controller: TenantsController;
  let tenant1: TenantEntity;
  let tenant2: TenantEntity;

  beforeAll(async () => {
    testDb = await createTestDatabase('tenants_access');
    repo = new TenantsRepository(
      testDb.app.getRepository(TenantEntity),
      testDb.scope,
    );
    service = new TenantsService(repo);
    const cancellationService = new TenantCancellationService(
      repo,
      testDb.app,
      testDb.scope,
    );
    controller = new TenantsController(service, cancellationService);

    tenant1 = await service.create('Alpha Trading');
    tenant2 = await service.create('Beta Logistics');
  }, 120000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('isolates reads and writes strictly to the target tenant id under roxira_app', async () => {
    const found1 = await repo.findById(tenant1.id);
    expect(found1?.id).toBe(tenant1.id);
    expect(found1?.name).toBe('Alpha Trading');

    // Updating tenant1 never mutates tenant2
    const renamed = await repo.updateName(tenant1.id, 'Alpha Renamed');
    expect(renamed?.name).toBe('Alpha Renamed');

    const vatUpdated = await repo.updateDefaultVatRate(tenant1.id, 0.12);
    expect(Number(vatUpdated?.defaultVatRate)).toBeCloseTo(0.12, 4);

    await repo.updateRequire2fa(tenant1.id, true);
    const updated1 = await repo.findById(tenant1.id);
    expect(updated1?.require2fa).toBe(true);

    // Tenant 2 remains completely untouched
    const untouched2 = await repo.findById(tenant2.id);
    expect(untouched2?.name).toBe('Beta Logistics');
    expect(untouched2?.require2fa).toBe(false);
    expect(Number(untouched2?.defaultVatRate)).not.toBeCloseTo(0.12, 4);
  });

  it('fails closed on missing, blank, or unknown tenant ids', async () => {
    await expect(repo.findById('')).rejects.toThrow(/non-empty tenant id/);
    await expect(repo.findById('   ')).rejects.toThrow(/non-empty tenant id/);
    await expect(repo.updateName('', 'Hack')).rejects.toThrow(/non-empty tenant id/);
    await expect(repo.updateSettings('  ', { timezone: 'UTC' })).rejects.toThrow(/non-empty tenant id/);
    await expect(repo.updateDefaultVatRate('', 0.5)).rejects.toThrow(/non-empty tenant id/);
    await expect(repo.updateRequire2fa('', true)).rejects.toThrow(/non-empty tenant id/);

    expect(await repo.findById(MISSING_TENANT_ID)).toBeNull();
    expect(await repo.updateName(MISSING_TENANT_ID, 'Ghost')).toBeNull();
    expect(await repo.updateSettings(MISSING_TENANT_ID, { timezone: 'UTC' })).toBeNull();
    await expect(
      service.updateSettings(MISSING_TENANT_ID, { timezone: 'UTC' }),
    ).rejects.toThrow(NotFoundException);

    // Neither real tenant was affected
    expect((await repo.findById(tenant1.id))?.name).toBe('Alpha Renamed');
    expect((await repo.findById(tenant2.id))?.name).toBe('Beta Logistics');
  });

  it('TenantsController fails closed when JWT tenantId is missing or unknown and scopes updates to JWT tenantId', async () => {
    const noTenantReq = { user: { userId: 'u1' } } as unknown as AuthenticatedRequest;
    await expect(controller.me(noTenantReq)).rejects.toThrow(ForbiddenException);
    await expect(
      controller.updateSettings(noTenantReq, { timezone: 'UTC' }),
    ).rejects.toThrow(ForbiddenException);

    const unknownTenantReq = {
      user: { userId: 'u1', tenantId: MISSING_TENANT_ID, tenantRole: TenantRole.OWNER },
    } as unknown as AuthenticatedRequest;
    await expect(controller.me(unknownTenantReq)).rejects.toThrow(ForbiddenException);
    await expect(
      controller.updateSettings(unknownTenantReq, { timezone: 'UTC' }),
    ).rejects.toThrow(NotFoundException);

    const t1Req = {
      user: { userId: 'u1', tenantId: tenant1.id, tenantRole: TenantRole.OWNER },
    } as unknown as AuthenticatedRequest;
    const me1 = await controller.me(t1Req);
    expect(me1.id).toBe(tenant1.id);

    const patched1 = await controller.updateSettings(t1Req, { timezone: 'Asia/Tehran', noEmployeeTelemetry: true });
    expect(patched1.id).toBe(tenant1.id);

    // Tenant 2 is untouched
    const t2After = await repo.findById(tenant2.id);
    expect(t2After?.noEmployeeTelemetry).toBe(false);
  });
});
