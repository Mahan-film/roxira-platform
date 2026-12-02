import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  AssistantLlmService,
  buildCandidates,
  CustomerDataDegradedException,
  parseKeyPoolProviders,
  readRoleModelIds,
  selectAttempts,
} from './services/assistant-llm.service';

const YAML = `
roles:
  free:
    description: x
    data_policy: non_sensitive_only
    models:
      - id: vendor/free-a:free
        price_per_1m: { in: 0, out: 0 }
      - id: vendor/free-b:free
  cheap:
    data_policy: standard
    models:
      - id: vendor/paid-a
      - id: vendor/free-b:free
  strong:
    models:
      - id: vendor/strong
other:
  - id: not/a-model
`;

describe('model registry roles', () => {
  it('reads every id of a role in file order', () => {
    expect(readRoleModelIds(YAML, 'free')).toEqual([
      'vendor/free-a:free',
      'vendor/free-b:free',
    ]);
    expect(readRoleModelIds(YAML, 'strong')).toEqual(['vendor/strong']);
  });

  it('puts free models first and paid as fallback, without duplicates', () => {
    expect(buildCandidates(YAML)).toEqual([
      { id: 'vendor/free-a:free', role: 'free' },
      { id: 'vendor/free-b:free', role: 'free' },
      { id: 'vendor/paid-a', role: 'cheap' },
    ]);
  });

  it('finds free and cheap models in the real config/models.yaml', () => {
    const text = fs.readFileSync(
      path.resolve(__dirname, '../../../../config/models.yaml'),
      'utf8',
    );
    const candidates = buildCandidates(text);
    expect(candidates[0].role).toBe('free');
    expect(candidates.some((c) => c.role === 'cheap')).toBe(true);
  });
});

describe('AssistantLlmService', () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'assistant-'));
  const file = path.join(dir, 'models.yaml');
  fs.writeFileSync(file, YAML);
  const writePolicy = (mode: string) =>
    fs.writeFileSync(
      path.join(dir, 'ai_data_policy.json'),
      fs.readFileSync(path.resolve(__dirname, '../../../../config/ai_data_policy.json'), 'utf8').replace(/"mode": "[a-z_]+"/, `"mode": "${mode}"`),
    );
  writePolicy('test_accounts');

  const configWith = (values: Record<string, string>) =>
    ({
      get: (key: string, fallback?: string) => values[key] ?? fallback,
    }) as never;

  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('falls back from a failing free model to the paid one with data_collection deny', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    global.fetch = jest.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.model !== 'vendor/paid-a') {
        return { ok: false, status: 429 } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'پاسخ', tool_calls: [] } }],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const service = new AssistantLlmService(
      configWith({ OPENROUTER_API_KEY: 'test', MODELS_CONFIG_PATH: file }),
    );
    const turn = await service.complete([{ role: 'user', content: 'x' }], []);

    expect(turn).toEqual({ model: 'vendor/paid-a', content: 'پاسخ', toolCalls: [] });
    expect(bodies.map((b) => b.model)).toEqual([
      'vendor/free-a:free',
      'vendor/free-b:free',
      'vendor/paid-a',
    ]);
    expect(bodies[0].provider).toBeUndefined();
    expect(bodies[2].provider).toEqual({ data_collection: 'deny' });
  });

  it('in production mode the assistant never calls a may-log (free) provider with tenant data', async () => {
    writePolicy('production');
    try {
      const models: string[] = [];
      global.fetch = jest.fn(async (_url: unknown, init?: { body?: string }) => {
        models.push(JSON.parse(String(init?.body)).model);
        return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
      }) as unknown as typeof fetch;
      const service = new AssistantLlmService(configWith({ OPENROUTER_API_KEY: 'test', MODELS_CONFIG_PATH: file }));
      await service.complete([{ role: 'user', content: 'x' }], []);
      expect(models).toEqual(['vendor/paid-a']);
      // a :free id listed under the paid role is never tried with tenant data either
      global.fetch = jest.fn(async (_url: unknown, init?: { body?: string }) => {
        models.push(JSON.parse(String(init?.body)).model);
        return { ok: false, status: 500, json: async () => ({}) };
      }) as unknown as typeof fetch;
      models.length = 0;
      await expect(service.complete([{ role: 'user', content: 'x' }], [])).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(models).toEqual(['vendor/paid-a']);
    } finally {
      writePolicy('test_accounts');
    }
  });

  it('refuses without a server key and never calls the network', async () => {
    global.fetch = jest.fn() as unknown as typeof fetch;
    const service = new AssistantLlmService(configWith({ MODELS_CONFIG_PATH: file }));
    await expect(
      service.complete([{ role: 'user', content: 'x' }], []),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('ignores tool calls when tool_choice is none', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: 'متن',
              tool_calls: [{ id: '1', type: 'function', function: { name: 'a', arguments: '{}' } }],
            },
          },
        ],
      }),
    })) as unknown as typeof fetch;
    const service = new AssistantLlmService(
      configWith({ OPENROUTER_API_KEY: 'test', MODELS_CONFIG_PATH: file }),
    );
    const turn = await service.complete([{ role: 'user', content: 'x' }], [], 'none');
    expect(turn.toolCalls).toEqual([]);
  });

  it('never drops the paid fallback behind many free models', () => {
    const many = [
      ...['a', 'b', 'c', 'd', 'e'].map((n) => ({ id: `f/${n}:free`, role: 'free' })),
      { id: 'p/one', role: 'cheap' },
      { id: 'p/two', role: 'cheap' },
    ];
    expect(selectAttempts(many).map((c) => c.id)).toEqual([
      'f/a:free',
      'f/b:free',
      'f/c:free',
      'p/one',
      'p/two',
    ]);
  });

  it('stops trying models once the total deadline has passed', async () => {
    global.fetch = jest.fn() as unknown as typeof fetch;
    const service = new AssistantLlmService(
      configWith({ OPENROUTER_API_KEY: 'test', MODELS_CONFIG_PATH: file }),
    );
    await expect(
      service.complete([{ role: 'user', content: 'x' }], [], 'auto', Date.now() - 1),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('routes to LiteLLM gateway when KEYPOOL_URL is configured', async () => {
    let capturedUrl = '';
    let capturedBody: any = null;
    global.fetch = jest.fn(async (url: string, init?: { body?: string }) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(String(init?.body));
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'پاسخ از درگاه', tool_calls: [] } }],
          usage: { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75 },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const service = new AssistantLlmService(
      configWith({
        KEYPOOL_URL: 'http://127.0.0.1:4000/v1',
        KEYPOOL_MASTER_KEY: 'master-key-xyz',
        MODELS_CONFIG_PATH: file,
      }),
    );
    const turn = await service.complete([{ role: 'user', content: 'سوال' }], []);

    expect(capturedUrl).toBe('http://127.0.0.1:4000/v1/chat/completions');
    expect(capturedBody.metadata.customer_data).toBe('true');
    expect(turn.content).toBe('پاسخ از درگاه');
    expect(turn.promptTokens).toBe(50);
    expect(turn.totalTokens).toBe(75);
    expect(turn.customerDataFallback).toBe(false);
  });

  it('throws CustomerDataDegradedException when CUSTOMER_DATA_FREE_FALLBACK is false and paid models fail', async () => {
    global.fetch = jest.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body));
      return { ok: false, status: 500 } as Response;
    }) as unknown as typeof fetch;

    const service = new AssistantLlmService(
      configWith({
        OPENROUTER_API_KEY: 'test',
        MODELS_CONFIG_PATH: file,
        CUSTOMER_DATA_FREE_FALLBACK: 'false',
      }),
    );

    await expect(
      service.complete([{ role: 'user', content: 'x' }], []),
    ).rejects.toBeInstanceOf(CustomerDataDegradedException);
  });

  it('marks customerDataFallback as true when free model serves customer request', async () => {
    global.fetch = jest.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body));
      if (body.model === 'vendor/free-a:free') {
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: 'پاسخ رایگان', tool_calls: [] } }],
          }),
        } as unknown as Response;
      }
      return { ok: false, status: 429 } as Response;
    }) as unknown as typeof fetch;

    const service = new AssistantLlmService(
      configWith({
        OPENROUTER_API_KEY: 'test',
        MODELS_CONFIG_PATH: file,
        CUSTOMER_DATA_FREE_FALLBACK: 'true',
      }),
    );

    const turn = await service.complete([{ role: 'user', content: 'x' }], []);
    expect(turn.customerDataFallback).toBe(true);
    expect(turn.model).toBe('vendor/free-a:free');
  });

  it('parses customer_data policy from real config/key_pool.yaml', () => {
    const text = fs.readFileSync(
      path.resolve(__dirname, '../../../../config/key_pool.yaml'),
      'utf8',
    );
    const pool = parseKeyPoolProviders(text);
    expect(pool['groq']?.customerData).toBe('forbidden');
    expect(pool['openrouter-paid']?.customerData).toBe('allowed');
    expect(pool['openrouter-private']?.customerData).toBe('allowed');
    expect(pool['openrouter-free']?.customerData).toBe('forbidden');
  });
});

describe('AssistantLlmService EU tenant routing', () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'assistant-eu-'));
  const file = path.join(dir, 'models.yaml');
  fs.writeFileSync(
    file,
    `
roles:
  eu_tenant:
    data_policy: eu_no_log
    models:
      - id: mistral-medium-latest
  free:
    data_policy: non_sensitive_only
    models:
      - id: vendor/free-a:free
  cheap:
    data_policy: standard
    models:
      - id: vendor/paid-a
`,
  );
  fs.writeFileSync(path.join(dir, 'ai_data_policy.json'), fs.readFileSync(path.resolve(__dirname, '../../../../config/ai_data_policy.json'), 'utf8'));
  const config = { get: (key: string, fallback?: string) => ({ OPENROUTER_API_KEY: 'test', MODELS_CONFIG_PATH: file, KEYPOOL_URL: 'http://gateway.invalid' })[key] ?? fallback } as never;
  const originalFetch = global.fetch;
  const originalEnv = process.env.ROXIRA_EU_TENANT_AI_PROFILE;
  afterEach(() => {
    global.fetch = originalFetch;
    if (originalEnv === undefined) delete process.env.ROXIRA_EU_TENANT_AI_PROFILE;
    else process.env.ROXIRA_EU_TENANT_AI_PROFILE = originalEnv;
  });

  const okFetch = (urls: string[], models: string[]) =>
    jest.fn(async (url: unknown, init?: { body?: unknown }) => {
      urls.push(String(url));
      models.push(JSON.parse(String(init?.body)).model);
      return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok', tool_calls: [] } }] }) } as unknown as Response;
    }) as unknown as typeof fetch;

  it('fails closed with a 503 and makes no network call when the EU profile is on and no EU-resident client exists', async () => {
    process.env.ROXIRA_EU_TENANT_AI_PROFILE = '1';
    const urls: string[] = [];
    const models: string[] = [];
    global.fetch = okFetch(urls, models);
    const service = new AssistantLlmService(config);
    expect(service.euProfileActive()).toBe(true);
    const call = service.complete([{ role: 'user', content: 'x' }], [], 'auto', undefined, { euTenant: true });
    await expect(call).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(call).rejects.toThrow(/EU-resident/);
    expect(urls).toEqual([]);
  });

  it('keeps the EU profile off by default: unset env means standard routing for EU tenants', () => {
    delete process.env.ROXIRA_EU_TENANT_AI_PROFILE;
    expect(new AssistantLlmService(config).euProfileActive()).toBe(false);
  });

  it('ignores the EU hint while the EU profile is off (standard routing, gateway first)', async () => {
    delete process.env.ROXIRA_EU_TENANT_AI_PROFILE;
    const urls: string[] = [];
    const models: string[] = [];
    global.fetch = okFetch(urls, models);
    const service = new AssistantLlmService(config);
    expect(service.euProfileActive()).toBe(false);
    await service.complete([{ role: 'user', content: 'x' }], [], 'auto', undefined, { euTenant: true });
    expect(urls[0]).toContain('gateway.invalid');
  });
});
