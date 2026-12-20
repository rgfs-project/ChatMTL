/**
 * Canonical API error contract (contracts §5).
 *
 * Each phase adds only the codes it uses; existing codes are never redefined.
 */
export const ErrorCode = {
  VALIDATION: 'VALIDATION',
  NOT_FOUND: 'NOT_FOUND',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  INTERNAL: 'INTERNAL',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
  PROVIDER_ERROR: 'PROVIDER_ERROR',
  PROVIDER_TIMEOUT: 'PROVIDER_TIMEOUT',
  MODEL_NOT_FOUND: 'MODEL_NOT_FOUND',
  GENERATION_NOT_FOUND: 'GENERATION_NOT_FOUND',
  CONVERSATION_MALFORMED: 'CONVERSATION_MALFORMED',
  GENERATION_IN_PROGRESS: 'GENERATION_IN_PROGRESS',
  GENERATION_CAPACITY: 'GENERATION_CAPACITY',
  CONTEXT_TOO_LARGE: 'CONTEXT_TOO_LARGE',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * Canonical error response body. `details` is optional and must never contain
 * stack traces, filesystem paths, upstream bodies, or secrets.
 */
export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

/**
 * Builds the canonical error DTO explicitly so no internal record can leak
 * into a response (INV-01, INV-03).
 */
export function createErrorBody(
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): ApiErrorBody {
  return details === undefined
    ? { error: { code, message } }
    : { error: { code, message, details } };
}
