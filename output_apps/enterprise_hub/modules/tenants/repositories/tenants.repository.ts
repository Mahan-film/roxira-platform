import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, Repository } from 'typeorm';
import { TenantScope } from '../../access/services/tenant-scope';
import { TenantEntity } from '../entities/tenant.entity';
import { TenantStatus } from '../enums/tenant-status.enum';

/**
 * لایه Repository ماژول Tenants — تنها نقطه دسترسی به جدول `tenants`.
 * Service و Controller هرگز مستقیماً به TypeORM دسترسی ندارند
 * (Rule #3 - AGENTS.md: Repository Pattern).
 */
@Injectable()
export class TenantsRepository {
  constructor(
    @InjectRepository(TenantEntity)
    private readonly repository: Repository<TenantEntity>,
    @Optional() private readonly scope?: TenantScope,
  ) {}

  private requireTenantId(id: string): string {
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (!trimmed) {
      throw new Error('TenantsRepository requires a non-empty tenant id');
    }
    return trimmed;
  }

  private runScoped<T>(
    id: string,
    fn: (repo: Repository<TenantEntity>) => Promise<T>,
  ): Promise<T> {
    const tenantId = this.requireTenantId(id);
    if (this.scope) {
      return this.scope.run(tenantId, (manager) =>
        fn(manager.getRepository(TenantEntity)),
      );
    }
    return fn(this.repository);
  }

  async create(data: Partial<TenantEntity>): Promise<TenantEntity> {
    const entity = this.repository.create(data);
    return this.repository.save(entity);
  }

  async findById(id: string): Promise<TenantEntity | null> {
    const tenantId = this.requireTenantId(id);
    return this.runScoped(tenantId, (repo) =>
      repo.findOne({ where: { id: tenantId } }),
    );
  }

  async findBySlug(slug: string): Promise<TenantEntity | null> {
    return this.repository.findOne({ where: { slug } });
  }

  async updateDefaultVatRate(
    id: string,
    defaultVatRate: number,
  ): Promise<TenantEntity | null> {
    const tenantId = this.requireTenantId(id);
    return this.runScoped(tenantId, async (repo) => {
      const res = await repo.update({ id: tenantId }, { defaultVatRate });
      if (!res.affected) return null;
      return repo.findOne({ where: { id: tenantId } });
    });
  }

  async updateName(id: string, name: string): Promise<TenantEntity | null> {
    const tenantId = this.requireTenantId(id);
    return this.runScoped(tenantId, async (repo) => {
      const res = await repo.update({ id: tenantId }, { name });
      if (!res.affected) return null;
      return repo.findOne({ where: { id: tenantId } });
    });
  }

  async updateSettings(
    id: string,
    fields: Partial<TenantEntity>,
  ): Promise<TenantEntity | null> {
    const tenantId = this.requireTenantId(id);
    return this.runScoped(tenantId, async (repo) => {
      const res = await repo.update({ id: tenantId }, fields);
      if (!res.affected) return null;
      return repo.findOne({ where: { id: tenantId } });
    });
  }

  async updateRequire2fa(id: string, require2fa: boolean): Promise<void> {
    const tenantId = this.requireTenantId(id);
    await this.runScoped(tenantId, async (repo) => {
      await repo.update({ id: tenantId }, { require2fa });
    });
  }

  async updateCancellation(
    id: string,
    status: TenantStatus,
    deleteAfter: Date | null,
    cancelledAt: Date | null,
    reason: string | null = null,
  ): Promise<TenantEntity | null> {
    const tenantId = this.requireTenantId(id);
    // Keep isActive=true during CANCELLED_READONLY so read/export endpoints remain accessible
    // through the grace window while AccessGuard blocks writes; markPurged sets isActive=false.
    return this.runScoped(tenantId, async (repo) => {
      const res = await repo.update(
        { id: tenantId },
        {
          status,
          deleteAfter,
          cancelledAt,
          cancellationReason: reason,
        },
      );
      if (!res.affected) return null;
      return repo.findOne({ where: { id: tenantId } });
    });
  }

  async findExpiredCancelledTenants(now = new Date()): Promise<TenantEntity[]> {
    return this.repository.find({
      where: {
        status: TenantStatus.CANCELLED_READONLY,
        deleteAfter: LessThanOrEqual(now),
      },
    });
  }

  async markPurged(id: string): Promise<void> {
    const tenantId = this.requireTenantId(id);
    await this.runScoped(tenantId, async (repo) => {
      await repo.update(
        { id: tenantId },
        {
          status: TenantStatus.PURGED,
          purgedAt: new Date(),
          isActive: false,
        },
      );
    });
  }

  /** Platform-operator listing (entitlements screen only; never exposed to tenants). */
  listAll(): Promise<TenantEntity[]> {
    return this.repository.find({ order: { name: 'ASC' }, take: 500 });
  }
}
