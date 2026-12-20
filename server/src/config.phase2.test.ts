import { describe, expect, it } from 'vitest';

import {
  ConfigError,
  GENERATION_DEFAULTS,
  loadConfig,
  MAX_TIMER_MS,
  PROVIDER_DEFAULTS,
  resolveGenerationSettings,
  resolveProviderSettings,
} from './config';

describe('Phase 2 configuration', () => {
  it('keeps health-only config compatible and resolves provider defaults when configured', () => {
    expect(resolveProviderSettings(loadConfig({}))).toBeNull();
    const config = loadConfig({ LLAMA_BASE_URL: 'http://127.0.0.1:8080' });
    expect(resolveProviderSettings(config)).toEqual({
      baseUrl: 'http://127.0.0.1:8080',
      apiKey: undefined,
      timeoutMs: PROVIDER_DEFAULTS.timeoutMs,
      defaultContextTokens: PROVIDER_DEFAULTS.defaultContextTokens,
      maxOutputTokens: PROVIDER_DEFAULTS.maxOutputTokens,
    });
    expect(resolveGenerationSettings(config)).toEqual(GENERATION_DEFAULTS);
  });

  it('validates explicit provider and bounded-retention settings', () => {
    const config = loadConfig({
      LLAMA_BASE_URL: 'https://llama.example.test/root/',
      LLAMA_API_KEY: 'server-only-key',
      PROVIDER_TIMEOUT_MS: '1500',
      DEFAULT_CONTEXT_TOKENS: '8192',
      MAX_OUTPUT_TOKENS: '256',
      GENERATION_TTL_MS: '1000',
      GENERATION_CAP: '7',
      SSE_HEARTBEAT_MS: '5000',
    });
    expect(resolveProviderSettings(config)).toEqual({
      baseUrl: 'https://llama.example.test/root/',
      apiKey: 'server-only-key',
      timeoutMs: 1500,
      defaultContextTokens: 8192,
      maxOutputTokens: 256,
    });
    expect(resolveGenerationSettings(config)).toEqual({
      retentionMs: 1000,
      cap: 7,
      heartbeatMs: 5000,
    });
  });

  it.each([
    ['ftp://127.0.0.1:8080', 'LLAMA_BASE_URL'],
    ['http://user:password@127.0.0.1:8080', 'LLAMA_BASE_URL'],
    ['http://127.0.0.1:8080?secret=value', 'LLAMA_BASE_URL'],
    ['http://127.0.0.1:8080', 'PROVIDER_TIMEOUT_MS'],
  ])('rejects unsafe or invalid configuration %s', (value, field) => {
    const env =
      field === 'PROVIDER_TIMEOUT_MS' ? { PROVIDER_TIMEOUT_MS: '0' } : { LLAMA_BASE_URL: value };
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(new RegExp(field));
  });

  it.each(['PROVIDER_TIMEOUT_MS', 'DEFAULT_CONTEXT_TOKENS', 'MAX_OUTPUT_TOKENS', 'GENERATION_CAP'])(
    'rejects non-positive %s values',
    (field) => {
      expect(() => loadConfig({ [field]: '0' })).toThrow(ConfigError);
      expect(() => loadConfig({ [field]: '-1' })).toThrow(ConfigError);
      expect(() => loadConfig({ [field]: '1.5' })).toThrow(ConfigError);
    },
  );

  it('rejects heartbeat intervals longer than the contract maximum', () => {
    expect(() => loadConfig({ SSE_HEARTBEAT_MS: '15001' })).toThrow(/SSE_HEARTBEAT_MS/);
  });

  it.each(['PROVIDER_TIMEOUT_MS', 'GENERATION_TTL_MS'] as const)(
    'accepts the Node timer boundary and rejects larger %s delays',
    (field) => {
      const atBoundary = loadConfig({ [field]: String(MAX_TIMER_MS) });
      expect(atBoundary[field]).toBe(MAX_TIMER_MS);
      expect(() => loadConfig({ [field]: String(MAX_TIMER_MS + 1) })).toThrow(ConfigError);
      expect(() => loadConfig({ [field]: String(MAX_TIMER_MS + 1) })).toThrow(new RegExp(field));
    },
  );

  it('does not echo embedded URL credentials in configuration errors', () => {
    expect(() => loadConfig({ LLAMA_BASE_URL: 'http://user:super-secret@127.0.0.1:8080' })).toThrow(
      /LLAMA_BASE_URL/,
    );
    try {
      loadConfig({ LLAMA_BASE_URL: 'http://user:super-secret@127.0.0.1:8080' });
    } catch (error) {
      expect((error as Error).message).not.toContain('super-secret');
    }
  });
});
