import { describe, expect, it, vi } from 'vitest';

import {
  resolveProviderCapabilities,
  type CapabilityEvidenceRecord,
  type ProviderCapabilityEvidence,
} from './capabilities';
import { fallbackTokenCount } from './counting';
import type { Provider } from './types';

function mockProvider(counter?: (body: string) => Promise<number>): Provider {
  return {
    listModels: async () => [],
    streamChat: async () => {},
    cancel: async () => {},
    ...(counter !== undefined ? { countRequestTokens: counter } : {}),
  };
}

function resolveCount(options: {
  configured?: boolean;
  evidence?: ProviderCapabilityEvidence;
  counter?: (body: string) => Promise<number>;
  body?: string;
}) {
  const body = options.body ?? '{"model":"m","messages":[{"role":"user","content":"é"}]}';
  const evidence: CapabilityEvidenceRecord = { p: options.evidence ?? {} };
  const resolved = resolveProviderCapabilities({
    providerId: 'p',
    config: {
      capabilities: {
        ...(options.configured !== undefined ? { requestTokenCount: options.configured } : {}),
      },
    },
    provider: mockProvider(options.counter),
    defaultContextTokens: 4096,
    evidence,
  });
  return { body, resolved };
}

describe('Phase 5 capability evidence and exact-body counting', () => {
  it('uses an exact-body counter only with config opt-in, adapter, and verified evidence', async () => {
    const counter = vi.fn(async () => 7);
    const { body, resolved } = resolveCount({
      configured: true,
      evidence: { requestTokenCount: 'verified' },
      counter,
    });
    expect(resolved.exactBodyCounterEnabled).toBe(true);
    expect(resolved.capabilities.requestTokenCount).toBe(true);
    expect(resolved.sources.requestTokenCount).toBe('verified-exact-body');
    await expect(resolved.countRequestTokens(body)).resolves.toBe(7);
    expect(counter).toHaveBeenCalledWith(body);
  });

  it.each([
    {
      name: 'verified but config false',
      configured: false,
      evidence: 'verified' as const,
      adapter: true,
    },
    {
      name: 'verified but config absent',
      configured: undefined,
      evidence: 'verified' as const,
      adapter: true,
    },
    {
      name: 'config true but evidence unknown',
      configured: true,
      evidence: 'unknown' as const,
      adapter: true,
    },
    {
      name: 'config true but evidence unverified',
      configured: true,
      evidence: 'unverified' as const,
      adapter: true,
    },
    {
      name: 'verified without an exact-body adapter',
      configured: true,
      evidence: 'verified' as const,
      adapter: false,
    },
    { name: 'absent evidence', configured: true, evidence: undefined, adapter: true },
  ])('falls back for $name', async ({ configured, evidence, adapter }) => {
    const counter = vi.fn(async () => 1);
    const { body, resolved } = resolveCount({
      configured,
      evidence: evidence === undefined ? undefined : { requestTokenCount: evidence },
      counter: adapter ? counter : undefined,
    });
    expect(resolved.exactBodyCounterEnabled).toBe(false);
    expect(resolved.capabilities.requestTokenCount).toBe(false);
    await expect(resolved.countRequestTokens(body)).resolves.toBe(fallbackTokenCount(body));
    expect(counter).not.toHaveBeenCalled();
  });

  it('never treats generic tokenize/probe evidence as exact-body verification', async () => {
    const counter = vi.fn(async () => 1);
    const { body, resolved } = resolveCount({
      configured: true,
      evidence: { tokenize: 'verified', probe: 'verified' } as ProviderCapabilityEvidence,
      counter,
    });
    await expect(resolved.countRequestTokens(body)).resolves.toBe(fallbackTokenCount(body));
    expect(counter).not.toHaveBeenCalled();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid counter result %s and uses fallback',
    async (result) => {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const body = '{"exact":true}';
      const resolved = resolveProviderCapabilities({
        providerId: 'p',
        config: { capabilities: { requestTokenCount: true } },
        provider: mockProvider(async () => result),
        defaultContextTokens: 4096,
        evidence: { p: { requestTokenCount: 'verified' } },
        logger,
      });
      await expect(resolved.countRequestTokens(body)).resolves.toBe(fallbackTokenCount(body));
      expect(logger.warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(body);
    },
  );

  it('falls back when the verified counter throws', async () => {
    const { body, resolved } = resolveCount({
      configured: true,
      evidence: { requestTokenCount: 'verified' },
      counter: async () => {
        throw new Error('sensitive counter failure');
      },
    });
    await expect(resolved.countRequestTokens(body)).resolves.toBe(fallbackTokenCount(body));
  });

  it('records absent/false/config/discovery tool capability sources', () => {
    const base = {
      providerId: 'p',
      provider: mockProvider(),
      defaultContextTokens: 4096,
    };
    expect(
      resolveProviderCapabilities({ ...base, config: { capabilities: {} } }).capabilities.tools,
    ).toBe(false);
    expect(
      resolveProviderCapabilities({
        ...base,
        config: { capabilities: { tools: false } },
      }).sources.tools,
    ).toBe('config');
    expect(
      resolveProviderCapabilities({
        ...base,
        config: { capabilities: { tools: true } },
      }).capabilities.tools,
    ).toBe(true);
    const discovered = resolveProviderCapabilities({
      ...base,
      config: { capabilities: { tools: true } },
      provider: Object.assign(mockProvider(), { discoveredCapabilities: {} }),
      evidence: { p: { discoveryCapabilities: 'verified' } },
    });
    expect(discovered.capabilities.tools).toBe(false);
    expect(discovered.sources.tools).toBe('discovery');
  });

  it('uses only verified config/discovery context lengths and otherwise the default', () => {
    const base = {
      providerId: 'p',
      provider: mockProvider(),
      defaultContextTokens: 4096,
      model: { id: 'm', contextLength: 16_384 },
    };
    expect(
      resolveProviderCapabilities({ ...base, config: { capabilities: {}, contextTokens: 8192 } })
        .contextTokens,
    ).toBe(8192);
    expect(
      resolveProviderCapabilities({ ...base, config: { capabilities: {} } }).contextTokens,
    ).toBe(4096);
    expect(
      resolveProviderCapabilities({
        ...base,
        config: { capabilities: {} },
        evidence: { p: { discoveryContextTokens: 'unverified' } },
      }).contextTokens,
    ).toBe(4096);
    const verified = resolveProviderCapabilities({
      ...base,
      config: { capabilities: {} },
      evidence: { p: { discoveryContextTokens: 'verified' } },
    });
    expect(verified.contextTokens).toBe(16_384);
    expect(verified.sources.contextTokens).toBe('discovery');
    expect(
      resolveProviderCapabilities({
        ...base,
        config: { capabilities: {}, contextTokens: 8192 },
        evidence: { p: { configContextTokens: 'unverified' } },
      }).contextTokens,
    ).toBe(4096);
  });
});
