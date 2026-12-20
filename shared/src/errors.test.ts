import { describe, expect, it } from 'vitest';

import { createErrorBody, ErrorCode } from './errors';

describe('ErrorCode', () => {
  it('exposes exactly the Phase 1 through Phase 5 error codes', () => {
    expect(Object.values(ErrorCode).sort()).toEqual([
      'CONFLICT',
      'CONTEXT_TOO_LARGE',
      'CONVERSATION_MALFORMED',
      'CSRF_INVALID',
      'ENDPOINT_NOT_ALLOWED',
      'FORBIDDEN',
      'GENERATION_CAPACITY',
      'GENERATION_IN_PROGRESS',
      'GENERATION_NOT_FOUND',
      'INTERNAL',
      'MODEL_NOT_FOUND',
      'NOT_FOUND',
      'PAYLOAD_TOO_LARGE',
      'PROVIDER_ERROR',
      'PROVIDER_NOT_FOUND',
      'PROVIDER_TIMEOUT',
      'PROVIDER_UNAVAILABLE',
      'RATE_LIMITED',
      'REGISTRATION_CLOSED',
      'UNAUTHENTICATED',
      'VALIDATION',
    ]);
  });
});

describe('createErrorBody (INV-01, INV-03)', () => {
  it('INV-01: builds the canonical error shape without details', () => {
    const body = createErrorBody(ErrorCode.NOT_FOUND, 'Not found');
    expect(body).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  });

  it('INV-03: includes details only when explicitly provided', () => {
    const body = createErrorBody(ErrorCode.VALIDATION, 'Request validation failed', {
      issues: [],
    });
    expect(body.error.details).toEqual({ issues: [] });
  });
});
