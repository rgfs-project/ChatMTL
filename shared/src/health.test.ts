import { describe, expect, it } from 'vitest';

import { createHealthResponse, isHealthResponse } from './health';

describe('createHealthResponse (INV-03)', () => {
  it('INV-03: builds an explicit DTO with exactly status and version', () => {
    const dto = createHealthResponse('1.2.3');
    expect(dto).toEqual({ status: 'ok', version: '1.2.3' });
    expect(Object.keys(dto).sort()).toEqual(['status', 'version']);
  });
});

describe('isHealthResponse (INV-03)', () => {
  it('INV-03: accepts the exact DTO regardless of field order', () => {
    expect(isHealthResponse({ version: '1.2.3', status: 'ok' })).toBe(true);
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a primitive', 'ok'],
    ['missing both fields', {}],
    ['missing status', { version: '1.2.3' }],
    ['missing version', { status: 'ok' }],
    ['a non-string version', { status: 'ok', version: 42 }],
    ['a non-string status', { status: 200, version: '1.2.3' }],
    ['the wrong status', { status: 'error', version: '1.2.3' }],
    ['an extra field', { status: 'ok', version: '1.2.3', extra: true }],
  ])('INV-03: rejects %s', (_label, value) => {
    expect(isHealthResponse(value)).toBe(false);
  });
});
