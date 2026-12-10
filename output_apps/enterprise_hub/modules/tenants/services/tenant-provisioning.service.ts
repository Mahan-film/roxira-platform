import { Injectable, Logger } from '@nestjs/common';

export type TenantProvisioningHook = (tenantId: string) => Promise<unknown>;

/**
 * Seeds data a new company needs from modules that sit above `access` (accounting, ...), without
 * `access` importing them (that would be a module cycle). A module registers a hook when it starts;
 * organisation creation calls `run` once the tenant and its owner exist.
 *
 * Fail-open on purpose: a failing hook is logged and sign-up still succeeds, because every seed
 * registered here also has a lazy fallback on first use (e.g. accounts on first ledger access).
 */
@Injectable()
export class TenantProvisioningService {
  private readonly logger = new Logger(TenantProvisioningService.name);
  private readonly hooks = new Map<string, TenantProvisioningHook>();

  register(name: string, hook: TenantProvisioningHook): void {
    this.hooks.set(name, hook);
  }

  async run(tenantId: string): Promise<void> {
    for (const [name, hook] of this.hooks) {
      try {
        await hook(tenantId);
      } catch (error) {
        this.logger.error(
          `Provisioning hook "${name}" failed for tenant ${tenantId}; the lazy fallback will seed it on first use: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
}
