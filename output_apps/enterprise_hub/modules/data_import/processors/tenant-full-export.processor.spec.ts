import 'reflect-metadata';
import { getQueueToken } from '@nestjs/bullmq';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { Job } from 'bullmq';
import { TENANT_EXPORT_QUEUE } from '../../tenants/services/tenant-cancellation.service';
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

  it('registers TENANT_EXPORT_QUEUE inside DataImportModule for TenantFullExportProcessor', () => {
    const imports: any[] = Reflect.getMetadata(MODULE_METADATA.IMPORTS, DataImportModule) ?? [];
    const bullExportProviders = imports.flatMap((imp) => {
      if (imp && Array.isArray(imp.exports)) return imp.exports;
      return [];
    });
    const hasExportQueue = bullExportProviders.some(
      (exp) => exp === getQueueToken(TENANT_EXPORT_QUEUE) || (exp && exp.provide === getQueueToken(TENANT_EXPORT_QUEUE)),
    );
    expect(hasExportQueue).toBe(true);
  });
});
