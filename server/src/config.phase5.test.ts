import { describe, expect, it } from 'vitest';

import {
  ConfigError,
  loadConfig,
  PROVIDER_DEFAULTS,
  resolveProviderSecuritySettings,
} from './config';
import { createSsrfPolicy } from './providers/ssrf';

describe('Phase 5 environment configuration', () => {
  it('defaults to local private providers and an explicit discovery TTL', () => {
    const settings = resolveProviderSecuritySettings(loadConfig({}));
    expect(settings).toEqual({
      allowPrivateProviderHosts: true,
      providerHostAllowlist: undefined,
      discoveryTtlMs: PROVIDER_DEFAULTS.discoveryTtlMs,
    });
    expect(settings.discoveryTtlMs).toBe(30_000);
  });

  it('parses private-host booleans, allowlist, and discovery TTL', () => {
    const config = loadConfig({
      ALLOW_PRIVATE_PROVIDER_HOSTS: 'false',
      PROVIDER_HOST_ALLOWLIST: 'localhost, 127.0.0.1, provider.example.test',
      PROVIDER_DISCOVERY_TTL_MS: '1234',
    });
    const settings = resolveProviderSecuritySettings(config);
    expect(settings.allowPrivateProviderHosts).toBe(false);
    expect(settings.discoveryTtlMs).toBe(1234);
    const policy = createSsrfPolicy({
      allowPrivate: settings.allowPrivateProviderHosts,
      allowlist: settings.providerHostAllowlist,
    });
    expect(policy.hostAllowlist.has('provider.example.test')).toBe(true);
    expect(policy.ipAllowlist.has('127.0.0.1')).toBe(true);
    expect(loadConfig({ ALLOW_PRIVATE_PROVIDER_HOSTS: '0' }).ALLOW_PRIVATE_PROVIDER_HOSTS).toBe(
      false,
    );
    expect(loadConfig({ ALLOW_PRIVATE_PROVIDER_HOSTS: '1' }).ALLOW_PRIVATE_PROVIDER_HOSTS).toBe(
      true,
    );
  });

  it.each([
    { PROVIDER_DISCOVERY_TTL_MS: '0' },
    { PROVIDER_DISCOVERY_TTL_MS: '-1' },
    { PROVIDER_DISCOVERY_TTL_MS: '2147483648' },
    { ALLOW_PRIVATE_PROVIDER_HOSTS: 'yes' },
  ])('rejects invalid Phase 5 environment %j', (env) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
  });

  it('rejects allowlist entries that are URLs, paths, credentials, or whitespace', () => {
    for (const allowlist of [
      'https://provider.example.test',
      'provider.example.test/path',
      'user@provider.example.test',
      'provider.example.test, other host',
    ]) {
      expect(() => createSsrfPolicy({ allowlist })).toThrow(TypeError);
    }
  });
});
