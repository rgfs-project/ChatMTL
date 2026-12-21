import { afterEach, describe, expect, it } from 'vitest';

import { ErrorCode } from '@shared/errors';
import type { ModelInfo } from '@shared/generation';

import { AppError } from '../errors/app-error';
import { createNullLogger } from '../logger';
import { ProviderError } from './errors';
import type { ProviderConfigEntry } from './provider-config';
import { ProviderRegistry } from './registry';
import type { Provider, ProviderChatRequest, ProviderStreamCallbacks } from './types';

class FakeProvider implements Provider {
  models: unknown = [{ id: 'model', contextLength: 8192 }];
  error: unknown = null;
  calls = 0;
  readonly requests: ProviderChatRequest[] = [];
  pending: Promise<unknown> | null = null;

  async listModels(): Promise<ModelInfo[]> {
    this.calls += 1;
    if (this.pending !== null) await this.pending;
    if (this.error !== null) throw this.error;
    return this.models as ModelInfo[];
  }

  async streamChat(
    request: ProviderChatRequest,
    callbacks: ProviderStreamCallbacks,
  ): Promise<void> {
    this.requests.push(request);
    callbacks.onContent('ok');
  }

  async cancel(): Promise<void> {}
}

function entry(id: string): ProviderConfigEntry {
  return {
    id,
    name: `Provider ${id}`,
    kind: 'openai-compatible',
    baseUrl: 'http://provider.test',
    apiKey: `${id}-secret`,
    timeoutMs: 1000,
    capabilities: { tools: true, requestTokenCount: true },
  };
}

const registries: ProviderRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
});

function fixture(
  providers: Record<string, FakeProvider>,
  options: { now?: () => number; ttl?: number } = {},
) {
  const registry = new ProviderRegistry({
    entries: Object.keys(providers).map(entry),
    providerFactory: (config) => {
      const provider = providers[config.id];
      if (provider === undefined) throw new Error('missing fake');
      return provider;
    },
    now: options.now,
    discoveryTtlMs: options.ttl ?? 30_000,
    logger: createNullLogger(),
  });
  registries.push(registry);
  return registry;
}

describe('provider registry and discovery cache', () => {
  it('lists two providers and grouped models without exposing secrets or unverified context', async () => {
    const a = new FakeProvider();
    const b = new FakeProvider();
    b.models = [{ id: 'other' }];
    const registry = fixture({ a, b });
    const groups = await registry.listProviderModels();
    expect(groups).toEqual([
      {
        providerId: 'a',
        providerName: 'Provider a',
        status: 'ready',
        stale: false,
        models: [{ id: 'model' }],
      },
      {
        providerId: 'b',
        providerName: 'Provider b',
        status: 'ready',
        stale: false,
        models: [{ id: 'other' }],
      },
    ]);
    const providers = await registry.listProviders();
    expect(providers.map((provider) => provider.id)).toEqual(['a', 'b']);
    expect(providers[0]?.capabilities.tools).toBe(true);
    expect(providers[0]?.capabilities.requestTokenCount).toBe(false);
    expect(JSON.stringify({ groups, providers })).not.toContain('secret');
    expect(JSON.stringify({ groups, providers })).not.toContain('provider.test');
  });

  it('uses a fresh per-provider TTL cache and refreshes exactly once on a miss', async () => {
    let now = 0;
    const a = new FakeProvider();
    const registry = fixture({ a }, { now: () => now, ttl: 10 });
    await expect(registry.validatePair('a', 'model')).resolves.toMatchObject({
      providerId: 'a',
      modelId: 'model',
    });
    await registry.validatePair('a', 'model');
    expect(a.calls).toBe(1);
    now = 5;
    await expect(registry.validatePair('a', 'missing')).rejects.toMatchObject({
      code: ErrorCode.MODEL_NOT_FOUND,
    });
    expect(a.calls).toBe(2);
    await expect(registry.validatePair('unknown', 'model')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_NOT_FOUND,
    });
    expect(a.calls).toBe(2);
  });

  it('never confuses a model valid on provider A with the same pair on provider B', async () => {
    const a = new FakeProvider();
    const b = new FakeProvider();
    b.models = [{ id: 'b-only' }];
    const registry = fixture({ a, b });
    await expect(registry.validatePair('a', 'model')).resolves.toMatchObject({ providerId: 'a' });
    await expect(registry.validatePair('b', 'model')).rejects.toMatchObject({
      code: ErrorCode.MODEL_NOT_FOUND,
    });
    expect(a.calls).toBe(1);
    expect(b.calls).toBe(2);
    await expect(registry.validatePair('b', 'b-only')).resolves.toMatchObject({
      providerId: 'b',
      modelId: 'b-only',
    });
  });

  it('returns last good as stale while one revalidation is in flight, then replaces it', async () => {
    let now = 0;
    const a = new FakeProvider();
    const registry = fixture({ a }, { now: () => now, ttl: 10 });
    expect((await registry.listProviderModels())[0]?.models).toEqual([{ id: 'model' }]);
    now = 11;
    let release!: (value: unknown) => void;
    a.pending = new Promise((resolve) => {
      release = resolve;
    });
    a.models = [{ id: 'new' }];
    const stale = await registry.listProviderModels();
    expect(stale[0]).toMatchObject({ status: 'stale', stale: true, models: [{ id: 'model' }] });
    expect(a.calls).toBe(2);
    const revalidation = registry.refreshProviderModels('a');
    release(undefined);
    await revalidation;
    a.pending = null;
    expect((await registry.listProviderModels())[0]).toMatchObject({
      status: 'ready',
      stale: false,
      models: [{ id: 'new' }],
    });
  });

  it('keeps last good stale after manual refresh failure and preserves the safe error', async () => {
    let now = 0;
    const a = new FakeProvider();
    const registry = fixture({ a }, { now: () => now, ttl: 10 });
    await registry.listProviderModels();
    now = 11;
    a.error = new ProviderError(ErrorCode.PROVIDER_TIMEOUT);
    await expect(registry.refreshProviderModels('a')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_TIMEOUT,
      status: 504,
    });
    const stale = await registry.listProviderModels();
    expect(stale[0]).toMatchObject({ status: 'stale', models: [{ id: 'model' }] });
    await expect(registry.refreshProviderModels('a')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_TIMEOUT,
    });
    a.error = null;
    a.models = [{ id: 'recovered' }];
    expect(await registry.refreshProviderModels('a')).toMatchObject({
      status: 'ready',
      stale: false,
      models: [{ id: 'recovered' }],
    });
  });

  it('marks last good stale when a manual refresh fails before the old TTL elapses', async () => {
    const a = new FakeProvider();
    const registry = fixture({ a }, { ttl: 60_000 });
    await registry.listProviderModels();
    a.error = new ProviderError(ErrorCode.PROVIDER_ERROR);
    await expect(registry.refreshProviderModels('a')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
    expect((await registry.listProviderModels())[0]).toMatchObject({
      status: 'stale',
      stale: true,
      models: [{ id: 'model' }],
    });
    // Settle the immediate stale-while-revalidate attempt before teardown.
    await expect(registry.refreshProviderModels('a')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
  });

  it('distinguishes a successful empty list from a never-successful unavailable provider', async () => {
    const empty = new FakeProvider();
    empty.models = [];
    const down = new FakeProvider();
    down.error = new ProviderError(ErrorCode.PROVIDER_UNAVAILABLE);
    const registry = fixture({ empty, down });
    const groups = await registry.listProviderModels();
    expect(groups[0]).toMatchObject({ status: 'ready', models: [] });
    expect(groups[1]).toMatchObject({ status: 'unavailable', stale: false, models: [] });
    await expect(registry.validatePair('down', 'model')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_UNAVAILABLE,
      status: 502,
    });
  });

  it('maps discovery deadline and malformed shapes exactly when no stale entry exists', async () => {
    const timeout = new FakeProvider();
    timeout.error = new ProviderError(ErrorCode.PROVIDER_TIMEOUT);
    const malformed = new FakeProvider();
    malformed.models = { data: [{ id: 'wrong-shape' }] };
    const registry = fixture({ timeout, malformed });
    await expect(registry.validatePair('timeout', 'model')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_TIMEOUT,
      status: 504,
    });
    await expect(registry.validatePair('malformed', 'model')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
      status: 502,
    });
  });

  it.each([
    null,
    {},
    [{ id: '' }],
    [{ id: 'duplicate' }, { id: 'duplicate' }],
    [{ id: 'bad-context', contextLength: -1 }],
  ])('rejects unexpected discovery shape %j as PROVIDER_ERROR', async (shape) => {
    const provider = new FakeProvider();
    provider.models = shape;
    const registry = fixture({ provider });
    await expect(registry.validatePair('provider', 'model')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
  });

  it('lists identifiable invalid entries as disabled with empty models', async () => {
    const registry = new ProviderRegistry({
      entries: [],
      disabled: [{ id: 'bad', name: 'Bad', reason: 'invalid' }],
      logger: createNullLogger(),
    });
    registries.push(registry);
    expect(await registry.listProviderModels()).toEqual([
      {
        providerId: 'bad',
        providerName: 'Bad',
        status: 'disabled',
        stale: false,
        models: [],
      },
    ]);
    await expect(registry.validatePair('bad', 'model')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_UNAVAILABLE,
    });
  });

  it('does not retain upstream errors or secrets in safe AppErrors', async () => {
    const provider = new FakeProvider();
    provider.error = new Error('https://user:secret@provider.test sensitive body');
    const registry = fixture({ provider });
    const error = await registry.validatePair('provider', 'model').catch((value: unknown) => value);
    expect(error).toBeInstanceOf(AppError);
    expect(JSON.stringify(error)).not.toContain('secret');
    expect(JSON.stringify(error)).not.toContain('sensitive body');
  });
});
