import { describe, expect, it, vi } from 'vitest';

import { ErrorCode } from '@shared/errors';

import { ProviderError } from './errors';
import { createSsrfPolicy, resolveProviderAddresses, validateProviderBaseUrl } from './ssrf';

function expectBlocked(value: string, policy = createSsrfPolicy()): void {
  expect(() => validateProviderBaseUrl(value, policy)).toThrowError(
    expect.objectContaining({ code: ErrorCode.ENDPOINT_NOT_ALLOWED }) as ProviderError,
  );
}

describe('provider SSRF validation (INV-19)', () => {
  it.each([
    'ftp://127.0.0.1/models',
    'file:///etc/passwd',
    'http://user:secret@127.0.0.1:8080',
    'http://127.0.0.1:8080#fragment',
    'http://127.0.0.1:8080?secret=value',
  ])('rejects invalid URL category %s', (value) => {
    expectBlocked(value);
  });

  it.each([
    'http://169.254.169.254/latest/meta-data',
    'http://169.254.1.1',
    'http://[fe80::1]',
    'http://[fd00:ec2::254]',
    'http://0.0.0.0',
    'http://224.0.0.1',
    'http://[ff02::1]',
    'http://metadata.google.internal',
  ])('always blocks link-local/metadata/special target %s', (value) => {
    expectBlocked(value, createSsrfPolicy({ allowPrivate: true }));
  });

  it('defaults to local private providers but can disable every private category', () => {
    const allowed = createSsrfPolicy();
    expect(allowed.allowPrivate).toBe(true);
    expect(() => validateProviderBaseUrl('http://127.0.0.1:8080', allowed)).not.toThrow();
    expect(() => validateProviderBaseUrl('http://10.0.0.8', allowed)).not.toThrow();
    expect(() => validateProviderBaseUrl('http://[::1]', allowed)).not.toThrow();

    const denied = createSsrfPolicy({ allowPrivate: false });
    for (const value of [
      'http://127.0.0.1',
      'http://10.0.0.1',
      'http://100.64.0.1',
      'http://172.16.0.1',
      'http://192.168.1.1',
      'http://198.18.0.1',
      'http://[::1]',
      'http://[fc00::1]',
      'http://2130706433',
      'http://[::ffff:127.0.0.1]',
      'http://[::ffff:7f00:1]',
    ]) {
      expectBlocked(value, denied);
    }
    expect(() => validateProviderBaseUrl('http://8.8.8.8', denied)).not.toThrow();
  });

  it('enforces hostname and IP allowlists', () => {
    const hosts = createSsrfPolicy({ allowlist: 'localhost, provider.example.test' });
    expect(() => validateProviderBaseUrl('http://localhost:8080', hosts)).not.toThrow();
    expectBlocked('http://other.example.test', hosts);

    const ips = createSsrfPolicy({ allowlist: '127.0.0.1' });
    expectBlocked('http://127.0.0.2', ips);
  });

  it('checks every DNS answer before returning a pin candidate', async () => {
    const resolver = vi.fn(async () => [
      { address: '8.8.8.8', family: 4 as const },
      { address: '127.0.0.1', family: 4 as const },
    ]);
    await expect(
      resolveProviderAddresses(
        'http://provider.example.test',
        createSsrfPolicy({ allowPrivate: false }),
        resolver,
      ),
    ).rejects.toMatchObject({ code: ErrorCode.ENDPOINT_NOT_ALLOWED });
    expect(resolver).toHaveBeenCalledOnce();
    expect(resolver).toHaveBeenCalledWith('provider.example.test');
  });

  it('normalizes mapped metadata answers and rejects them even in local mode', async () => {
    await expect(
      resolveProviderAddresses(
        'http://provider.example.test',
        createSsrfPolicy({ allowPrivate: true }),
        async () => [{ address: '::ffff:a9fe:a9fe', family: 6 }],
      ),
    ).rejects.toMatchObject({ code: ErrorCode.ENDPOINT_NOT_ALLOWED });
  });

  it('allows a hostname only when its resolved addresses satisfy an IP allowlist', async () => {
    const policy = createSsrfPolicy({ allowlist: '127.0.0.1' });
    await expect(
      resolveProviderAddresses('http://localhost:8080', policy, async () => [
        { address: '127.0.0.1', family: 4 },
      ]),
    ).resolves.toEqual([{ address: '127.0.0.1', family: 4 }]);
    await expect(
      resolveProviderAddresses('http://localhost:8080', policy, async () => [
        { address: '127.0.0.2', family: 4 },
      ]),
    ).rejects.toMatchObject({ code: ErrorCode.ENDPOINT_NOT_ALLOWED });
  });
});
