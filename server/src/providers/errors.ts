import { ErrorCode } from '@shared/errors';

import { AppError } from '../errors/app-error';

export type ProviderErrorCode =
  | typeof ErrorCode.PROVIDER_UNAVAILABLE
  | typeof ErrorCode.PROVIDER_ERROR
  | typeof ErrorCode.PROVIDER_TIMEOUT
  | typeof ErrorCode.PROVIDER_NOT_FOUND
  | typeof ErrorCode.ENDPOINT_NOT_ALLOWED;

const SAFE_MESSAGES: Record<ProviderErrorCode, string> = {
  [ErrorCode.PROVIDER_UNAVAILABLE]: 'The model provider is unavailable',
  [ErrorCode.PROVIDER_ERROR]: 'The model provider returned an error',
  [ErrorCode.PROVIDER_TIMEOUT]: 'The model provider timed out',
  [ErrorCode.PROVIDER_NOT_FOUND]: 'The selected provider is not available',
  [ErrorCode.ENDPOINT_NOT_ALLOWED]: 'The provider endpoint is not allowed',
};

/**
 * Safe provider failure. Upstream bodies, URLs, headers, and parser errors are
 * intentionally not retained on this object or included in its message.
 */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;

  constructor(code: ProviderErrorCode) {
    super(SAFE_MESSAGES[code]);
    this.name = 'ProviderError';
    this.code = code;
  }
}

/** Internal signal used when the server itself aborted an upstream request. */
export class ProviderCancelledError extends Error {
  constructor() {
    super('Provider request cancelled');
    this.name = 'ProviderCancelledError';
  }
}

function isProviderErrorCode(code: string): code is ProviderErrorCode {
  return (Object.values(ErrorCode) as string[]).includes(code) && code in SAFE_MESSAGES;
}

export function normalizeProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) {
    return error;
  }
  if (error instanceof AppError && isProviderErrorCode(error.code)) {
    return new ProviderError(error.code);
  }
  if (error instanceof ProviderCancelledError) {
    return new ProviderError(ErrorCode.PROVIDER_UNAVAILABLE);
  }
  return new ProviderError(ErrorCode.PROVIDER_ERROR);
}

/** Maps only safe provider categories to the canonical API error contract. */
export function providerErrorToAppError(error: unknown): AppError {
  const normalized = normalizeProviderError(error);
  switch (normalized.code) {
    case ErrorCode.PROVIDER_UNAVAILABLE:
      return AppError.providerUnavailable();
    case ErrorCode.PROVIDER_TIMEOUT:
      return AppError.providerTimeout();
    case ErrorCode.PROVIDER_ERROR:
      return AppError.providerError();
    case ErrorCode.PROVIDER_NOT_FOUND:
      return AppError.providerNotFound();
    case ErrorCode.ENDPOINT_NOT_ALLOWED:
      return AppError.endpointNotAllowed();
  }
}
