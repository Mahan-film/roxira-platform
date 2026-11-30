import { TenantProvisioningService } from './tenant-provisioning.service';

describe('TenantProvisioningService', () => {
  it('runs every registered hook with the tenant id', async () => {
    const service = new TenantProvisioningService();
    const a = jest.fn().mockResolvedValue(undefined);
    const b = jest.fn().mockResolvedValue(undefined);
    service.register('a', a);
    service.register('b', b);
    await service.run('t1');
    expect(a).toHaveBeenCalledWith('t1');
    expect(b).toHaveBeenCalledWith('t1');
  });

  it('logs a failing hook and carries on, so sign-up still succeeds', async () => {
    const service = new TenantProvisioningService();
    const after = jest.fn().mockResolvedValue(undefined);
    service.register('boom', jest.fn().mockRejectedValue(new Error('db down')));
    service.register('after', after);
    await expect(service.run('t1')).resolves.toBeUndefined();
    expect(after).toHaveBeenCalledWith('t1');
  });

  it('does nothing without hooks', async () => {
    await expect(new TenantProvisioningService().run('t1')).resolves.toBeUndefined();
  });
});
