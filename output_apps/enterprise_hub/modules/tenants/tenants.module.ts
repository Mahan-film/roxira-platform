import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JWT_DEFAULT_EXPIRES_IN } from '../auth/constants/auth.constants';
import { UserEntity } from '../auth/entities/user.entity';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantScope } from '../access/services/tenant-scope';
import { AuthRepository } from '../auth/repositories/auth.repository';
import { TenantsController } from './controllers/tenants.controller';
import { LegalEntityEntity } from './entities/legal-entity.entity';
import { TenantEntity } from './entities/tenant.entity';
import { EmployeeTelemetryGuard } from './guards/employee-telemetry.guard';
import { CancelledReadonlyGuard } from './guards/cancelled-readonly.guard';
import { TenantPurgeProcessor } from './processors/tenant-purge.processor';
import { LegalEntitiesRepository } from './repositories/legal-entities.repository';
import { TenantsRepository } from './repositories/tenants.repository';
import { LegalEntitiesService } from './services/legal-entities.service';
import {
  TENANT_EXPORT_QUEUE,
  TENANT_PURGE_QUEUE,
  TenantCancellationService,
} from './services/tenant-cancellation.service';
import { TenantProvisioningService } from './services/tenant-provisioning.service';
import { TenantsService } from './services/tenants.service';

/**
 * ماژول سازمان‌ها (مستأجرها).
 *
 * Layer Boundaries (طبق AGENTS.md):
 * - Controller: مسیریابی سازمان جاری و مدیریت اعضا.
 * - Service: منطق کسب‌وکار (ساخت اسلاگ یکتا، مدیریت اعضا).
 * - Repository: تنها لایه با دسترسی مستقیم به جدول tenants.
 *
 * برای مدیریت اعضا، همان `AuthRepository` ماژول Auth به‌صورت مستقیم اینجا
 * ارائه می‌شود (بدون import ماژول Auth) تا از وابستگی چرخه‌ای Auth ↔ Tenants
 * پرهیز شود؛ جدول users تنها از طریق Repository قابل دسترسی است.
 *
 * احراز هویت با همان `JwtAuthGuard` و کلید امضای ماژول Auth بازاستفاده می‌شود
 * (مطابق CrmModule) و شناسه مستأجر تنها از پیلود JWT خوانده می‌شود (Rule #4).
 */
const tenantExportQueueModule = BullModule.registerQueue({
  name: TENANT_EXPORT_QUEUE,
});
const tenantPurgeQueueModule = BullModule.registerQueue({
  name: TENANT_PURGE_QUEUE,
});

@Module({
  imports: [
    TypeOrmModule.forFeature([TenantEntity, LegalEntityEntity, UserEntity]),
    tenantExportQueueModule,
    tenantPurgeQueueModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET', ''),
        signOptions: {
          expiresIn: config.get<string>(
            'JWT_EXPIRES_IN',
            JWT_DEFAULT_EXPIRES_IN,
          ),
        },
      }),
    }),
  ],
  controllers: [TenantsController],
  providers: [
    TenantsService,
    TenantProvisioningService,
    TenantsRepository,
    LegalEntitiesService,
    LegalEntitiesRepository,
    TenantScope,
    AuthRepository,
    JwtAuthGuard,
    EmployeeTelemetryGuard,
    TenantCancellationService,
    TenantPurgeProcessor,
    CancelledReadonlyGuard,
  ],
  exports: [
    tenantExportQueueModule,
    TenantsService,
    TenantProvisioningService,
    TenantsRepository,
    LegalEntitiesService,
    EmployeeTelemetryGuard,
    TenantCancellationService,
    CancelledReadonlyGuard,
  ],
})
export class TenantsModule {}
