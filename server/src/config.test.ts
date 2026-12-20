import { describe, expect, it } from 'vitest';

import {
  AUTH_DEFAULTS,
  ConfigError,
  DEFAULT_LOCAL_USER_ID,
  loadConfig,
  resolveAuthSettings,
  resolveLocalUserId,
} from './config';

describe('loadConfig', () => {
  it('applies safe defaults when no variables are set', () => {
    expect(loadConfig({})).toEqual({
      PORT: 3000,
      DATA_DIR: './data',
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
    });
  });

  it('parses valid explicit values', () => {
    const config = loadConfig({
      PORT: '8080',
      DATA_DIR: '/tmp/chatds-data',
      NODE_ENV: 'production',
      LOG_LEVEL: 'debug',
    });
    expect(config).toEqual({
      PORT: 8080,
      DATA_DIR: '/tmp/chatds-data',
      NODE_ENV: 'production',
      LOG_LEVEL: 'debug',
    });
  });

  it('treats empty strings as unset so defaults apply', () => {
    const config = loadConfig({ PORT: '', DATA_DIR: '', NODE_ENV: '', LOG_LEVEL: '' });
    expect(config.PORT).toBe(3000);
    expect(config.DATA_DIR).toBe('./data');
    expect(config.NODE_ENV).toBe('development');
    expect(config.LOG_LEVEL).toBe('info');
  });

  it('accepts PORT=0 for ephemeral ports', () => {
    expect(loadConfig({ PORT: '0' }).PORT).toBe(0);
  });

  it.each(['abc', '-1', '65536', '3.5'])('rejects invalid PORT %s with a clear message', (port) => {
    expect(() => loadConfig({ PORT: port })).toThrow(ConfigError);
    expect(() => loadConfig({ PORT: port })).toThrow(/PORT/);
  });

  it('rejects an unknown NODE_ENV', () => {
    expect(() => loadConfig({ NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
  });

  it('rejects an unknown LOG_LEVEL', () => {
    expect(() => loadConfig({ LOG_LEVEL: 'verbose' })).toThrow(/LOG_LEVEL/);
  });

  it('lists every problem found, not just the first', () => {
    try {
      loadConfig({ PORT: 'abc', NODE_ENV: 'staging' });
      expect.unreachable('loadConfig should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as Error).message;
      expect(message).toMatch(/PORT/);
      expect(message).toMatch(/NODE_ENV/);
    }
  });

  it('ignores unrelated environment variables', () => {
    const config = loadConfig({ PATH: '/usr/bin', HOME: '/root', PORT: '3001' });
    expect(config.PORT).toBe(3001);
  });

  it('INV-14: uses the fixed local identity only for explicit legacy adoption', () => {
    expect(resolveLocalUserId(loadConfig({}))).toBe(DEFAULT_LOCAL_USER_ID);
    const configured = '11111111-1111-1111-1111-111111111111';
    expect(resolveLocalUserId(loadConfig({ LOCAL_USER_ID: configured }))).toBe(configured);
  });

  it.each(['AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA', '_system', '../outside', 'not-a-uuid'])(
    'INV-14: rejects non-canonical LOCAL_USER_ID %s at boot',
    (value) => {
      expect(() => loadConfig({ LOCAL_USER_ID: value })).toThrow(/LOCAL_USER_ID/);
    },
  );

  it('INV-29: defaults to closed registration and bounded session lifetimes', () => {
    expect(resolveAuthSettings(loadConfig({}))).toEqual({
      registrationMode: AUTH_DEFAULTS.registrationMode,
      sessionAbsoluteTtlMs: AUTH_DEFAULTS.sessionAbsoluteTtlMs,
      sessionIdleTtlMs: AUTH_DEFAULTS.sessionIdleTtlMs,
      secureCookie: false,
    });
    expect(
      resolveAuthSettings(
        loadConfig({
          NODE_ENV: 'production',
          REGISTRATION_MODE: 'open',
          SESSION_ABSOLUTE_TTL: '1000',
          SESSION_IDLE_TTL: '500',
        }),
      ),
    ).toEqual({
      registrationMode: 'open',
      sessionAbsoluteTtlMs: 1000,
      sessionIdleTtlMs: 500,
      secureCookie: true,
    });
  });

  it.each(['0', '-1', '1.5', '2147483648'])('rejects invalid session TTL %s', (value) => {
    expect(() => loadConfig({ SESSION_ABSOLUTE_TTL: value })).toThrow(ConfigError);
    expect(() => loadConfig({ SESSION_IDLE_TTL: value })).toThrow(ConfigError);
  });

  it('rejects an unknown registration mode', () => {
    expect(() => loadConfig({ REGISTRATION_MODE: 'invite' })).toThrow(/REGISTRATION_MODE/);
  });
});
