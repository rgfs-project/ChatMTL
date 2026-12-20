import { describe, expect, it } from 'vitest';

import { createLogger, createNullLogger, REDACTED, redactHeaders, redactValue } from './logger';

function captureStream() {
  const lines: string[] = [];
  return {
    lines,
    stream: {
      write: (chunk: string) => {
        lines.push(chunk);
      },
    },
  };
}

function lastEntry(lines: string[]): Record<string, unknown> {
  const line = lines.at(-1);
  if (line === undefined) {
    throw new Error('no log line captured');
  }
  return JSON.parse(line) as Record<string, unknown>;
}

describe('createLogger', () => {
  it('writes one structured JSON object per line', () => {
    const { lines, stream } = captureStream();
    const logger = createLogger({
      level: 'debug',
      stream,
      now: () => new Date('2026-01-02T03:04:05.000Z'),
    });
    logger.info('hello', { detail: 42 });

    expect(lines).toHaveLength(1);
    expect(lastEntry(lines)).toEqual({
      detail: 42,
      level: 'info',
      time: '2026-01-02T03:04:05.000Z',
      msg: 'hello',
    });
  });

  it('suppresses entries below the configured level', () => {
    const { lines, stream } = captureStream();
    const logger = createLogger({ level: 'warn', stream });
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');

    expect(lines).toHaveLength(2);
    expect(lines.map((line) => (JSON.parse(line) as { msg: string }).msg)).toEqual(['w', 'e']);
  });

  it('redacts secret-like fields at any depth', () => {
    const { lines, stream } = captureStream();
    const logger = createLogger({ level: 'debug', stream });
    logger.info('login', {
      password: 'hunter2',
      nested: { apiKey: 'key', token: 'tok', safe: 'visible' },
      list: [{ secret: 's' }],
      safe: 'visible',
    });

    const entry = lastEntry(lines);
    expect(entry.password).toBe(REDACTED);
    expect(entry.nested).toEqual({ apiKey: REDACTED, token: REDACTED, safe: 'visible' });
    expect(entry.list).toEqual([{ secret: REDACTED }]);
    expect(entry.safe).toBe('visible');
    expect(JSON.stringify(entry)).not.toContain('hunter2');
  });

  it('redacts keys case-insensitively', () => {
    expect(redactValue({ Password: 'x', AUTHORIZATION: 'y', Api_Key: 'z' })).toEqual({
      Password: REDACTED,
      AUTHORIZATION: REDACTED,
      Api_Key: REDACTED,
    });
  });

  it('serializes Error instances instead of dropping them', () => {
    const { lines, stream } = captureStream();
    const logger = createLogger({ level: 'debug', stream });
    logger.error('boom', { err: new Error('something failed') });

    const entry = lastEntry(lines);
    const err = entry.err as Record<string, unknown>;
    expect(err.name).toBe('Error');
    expect(err.message).toBe('something failed');
    expect(typeof err.stack).toBe('string');
  });

  it('does not let log fields override core fields', () => {
    const { lines, stream } = captureStream();
    const logger = createLogger({ level: 'debug', stream });
    logger.info('real message', { msg: 'fake', level: 'error', time: 'fake' });

    const entry = lastEntry(lines);
    expect(entry.msg).toBe('real message');
    expect(entry.level).toBe('info');
    expect(entry.time).not.toBe('fake');
  });

  it('createNullLogger discards output without throwing', () => {
    const logger = createNullLogger();
    expect(() => logger.error('anything', { password: 'x' })).not.toThrow();
  });
});

describe('redactHeaders', () => {
  it('redacts authorization, cookies, and API keys but keeps safe headers', () => {
    expect(
      redactHeaders({
        authorization: 'Bearer secret',
        cookie: 'session=abc',
        'set-cookie': 'session=abc',
        'x-api-key': 'key',
        'content-type': 'application/json',
      }),
    ).toEqual({
      authorization: REDACTED,
      cookie: REDACTED,
      'set-cookie': REDACTED,
      'x-api-key': REDACTED,
      'content-type': 'application/json',
    });
  });
});
