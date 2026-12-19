import 'reflect-metadata';
import { getQueueToken } from '@nestjs/bullmq';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { Job } from 'bullmq';
import { TENANT_EXPORT_QUEUE } from '../../tenants/services/tenant-cancellation.service';
import { TenantsModule } from '../../tenants/tenants.module';
import { DataImportModule } from '../data-import.module';
import { TenantFullExportProcessor } from './tenant-full-export.processor';

describe('TenantFullExportProcessor', () => {
  let processor: TenantFullExportProcessor;
  let exportService: any;

  beforeEach(() => {
    exportService = {
      generateFullExportZip: jest.fn(),
    };
    processor = new TenantFullExportProcessor(exportService);
  });

  it('generates full export zip and returns metadata on success', async () => {
    exportService.generateFullExportZip.mockResolvedValue({
      buffer: Buffer.from('mock-zip'),
      metadata: {
        checksum: 'abc123sha256',
        tenantId: 'tenant-100',
        exportedAt: new Date().toISOString(),
        tableCount: 15,
        totalRows: 120,
        files: ['customers.csv', 'invoices.csv'],
      },
      filename: 'tenant-100-export-20261116.zip',
    });

    const job = {
      id: 'job-1',
      data: { tenantId: 'tenant-100' },
    } as unknown as Job;

    const result = await processor.process(job);

    expect(exportService.generateFullExportZip).toHaveBeenCalledWith('tenant-100');
    expect(result).toEqual({
      success: true,
      filename: 'tenant-100-export-20261116.zip',
      checksum: 'abc123sha256',
    });
  });

  it('registers TENANT_EXPORT_QUEUE once in TenantsModule and avoids duplicate registration in DataImportModule', () => {
    const tenantImports: any[] = Reflect.getMetadata(MODULE_METADATA.IMPORTS, TenantsModule) ?? [];
    const tenantBullExports = tenantImports.flatMap((imp) =>
      imp && Array.isArray(imp.exports) ? imp.exports : [],
    );
    const hasExportQueueInTenants = tenantBullExports.some(
      (exp) => exp === getQueueToken(TENANT_EXPORT_QUEUE) || (exp && exp.provide === getQueueToken(TENANT_EXPORT_QUEUE)),
    );
    expect(hasExportQueueInTenants).toBe(true);

    const dataImportImports: any[] = Reflect.getMetadata(MODULE_METADATA.IMPORTS, DataImportModule) ?? [];
    expect(dataImportImports).toContain(TenantsModule);

    const dataImportBullExports = dataImportImports.flatMap((imp) =>
      imp && Array.isArray(imp.exports) ? imp.exports : [],
    );
    const hasDuplicateExportQueue = dataImportBullExports.some(
      (exp) => exp === getQueueToken(TENANT_EXPORT_QUEUE) || (exp && exp.provide === getQueueToken(TENANT_EXPORT_QUEUE)),
    );
    expect(hasDuplicateExportQueue).toBe(false);
  });
});
