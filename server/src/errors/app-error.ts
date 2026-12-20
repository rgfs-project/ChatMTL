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
}
