/**
 * Canonical API error contract (contracts §5).
 *
 * Phase 1 introduces only the codes this phase uses. Later phases extend this
 * table; they never redefine existing codes.
 */
export const ErrorCode = {
  VALIDATION: 'VALIDATION',
  NOT_FOUND: 'NOT_FOUND',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  INTERNAL: 'INTERNAL',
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
