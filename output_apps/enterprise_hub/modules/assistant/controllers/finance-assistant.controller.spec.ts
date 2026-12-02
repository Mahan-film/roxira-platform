import 'reflect-metadata';
import { ServiceUnavailableException } from '@nestjs/common';
import { FinanceAssistantController } from './finance-assistant.controller';

jest.mock('../../tenants/tenant-context', () => ({
  requireTenantId: jest.fn(() => 'tenant-1'),
}));

describe('FinanceAssistantController feature flag', () => {
  const build = (value?: string) => {
    const service = {
      chat: jest.fn().mockResolvedValue({ answer: 'ok' }),
      transcribe: jest.fn().mockResolvedValue({ text: 'hi' }),
      voiceAvailable: jest.fn().mockReturnValue(true),
      context: jest.fn().mockResolvedValue({ language: 'de', direction: 'ltr', currency: 'EUR', numberLocale: 'de-DE' }),
    };
    const config = { get: (_k: string, fallback?: string) => value ?? fallback };
    return { service, controller: new FinanceAssistantController(service as never, config as never) };
  };
  const req = {} as never;

  it('is off by default: chat and transcribe return 503 and reach no service', async () => {
    const { controller, service } = build(undefined);
    await expect(controller.chat(req, { message: 'x' } as never)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(controller.transcribe(req, undefined, {} as never)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(service.chat).not.toHaveBeenCalled();
    expect(service.transcribe).not.toHaveBeenCalled();
  });

  it('works when ASSISTANT_ENABLED=true and passes the language hint only', async () => {
    const { controller, service } = build('true');
    await expect(controller.chat(req, { message: 'x' } as never)).resolves.toEqual({ answer: 'ok' });
    const file = { buffer: Buffer.alloc(1), size: 1 };
    await expect(controller.transcribe(req, file, { language: 'de' })).resolves.toEqual({ text: 'hi' });
    expect(service.transcribe).toHaveBeenCalledWith(req, file, 'de');
    await expect(controller.context(req)).resolves.toMatchObject({ enabled: true, language: 'de', direction: 'ltr', currency: 'EUR' });
  });
});
