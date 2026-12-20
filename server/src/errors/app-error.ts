import { ErrorCode } from '@shared/errors';

/** Operational error carrying its canonical API mapping (contracts §5). */
export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static validation(message: string, details?: Record<string, unknown>): AppError {
    return new AppError(400, ErrorCode.VALIDATION, message, details);
  }

  static notFound(message = 'Not found'): AppError {
    return new AppError(404, ErrorCode.NOT_FOUND, message);
  }

  static payloadTooLarge(message = 'Request body too large'): AppError {
    return new AppError(413, ErrorCode.PAYLOAD_TOO_LARGE, message);
  }

  static providerUnavailable(message = 'The model provider is unavailable'): AppError {
    return new AppError(502, ErrorCode.PROVIDER_UNAVAILABLE, message);
  }

  static providerError(message = 'The model provider returned an error'): AppError {
    return new AppError(502, ErrorCode.PROVIDER_ERROR, message);
  }

  static providerTimeout(message = 'The model provider timed out'): AppError {
    return new AppError(504, ErrorCode.PROVIDER_TIMEOUT, message);
  }

  static modelNotFound(message = 'The selected model is not available'): AppError {
    return new AppError(400, ErrorCode.MODEL_NOT_FOUND, message);
  }

  static generationNotFound(message = 'Generation not found'): AppError {
    return new AppError(404, ErrorCode.GENERATION_NOT_FOUND, message);
  }
}
