import { Controller, Get, Req, Res, StreamableFile, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AccessAction, AccessModule } from '../../access/catalogue';
import { ModuleAccess, RequireAction } from '../../access/decorators';
import { AuthenticatedRequest, JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { requireTenantId } from '../../tenants/tenant-context';
import { TenantSqlExport, TenantSqlExportService } from '../services/tenant-sql-export.service';

type DownloadResponse = { setHeader(name: string, value: string): unknown };

/**
 * SQL and SQLite downloads of the tenant's own data. Same guard, module and action as the other
 * tenant exports (TenantExportController); neither endpoint takes input, so there is no DTO.
 */
@ApiTags('Data Import - Tenant Export (استخراج داده‌های مستأجر)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@ModuleAccess(AccessModule.DATA_IMPORT)
@Controller('enterprise-hub/data-import/export')
export class TenantSqlExportController {
  constructor(private readonly sqlExport: TenantSqlExportService) {}

  private send(file: TenantSqlExport, res: DownloadResponse): StreamableFile {
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    return new StreamableFile(file.body);
  }

  @Get('sql')
  @RequireAction(AccessAction.EXPORT)
  @ApiOperation({ summary: 'خروجی SQL (دستورهای INSERT) از داده‌های خود مستأجر' })
  @ApiProduces('application/sql')
  @ApiResponse({ status: 200, description: 'فایل SQL با توضیح نسخهٔ طرح در ابتدای فایل' })
  async exportSql(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: DownloadResponse,
  ): Promise<StreamableFile> {
    return this.send(await this.sqlExport.exportSql(requireTenantId(req)), res);
  }

  @Get('sqlite')
  @RequireAction(AccessAction.EXPORT)
  @ApiOperation({ summary: 'خروجی فایل SQLite از داده‌های خود مستأجر' })
  @ApiProduces('application/vnd.sqlite3')
  @ApiResponse({ status: 200, description: 'پایگاه دادهٔ SQLite' })
  async exportSqlite(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: DownloadResponse,
  ): Promise<StreamableFile> {
    return this.send(await this.sqlExport.exportSqlite(requireTenantId(req)), res);
  }
}
