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

  static conversationMalformed(message = 'Conversation is malformed'): AppError {
    return new AppError(422, ErrorCode.CONVERSATION_MALFORMED, message);
  }

  static generationInProgress(details?: Record<string, unknown>): AppError {
    return new AppError(
      409,
      ErrorCode.GENERATION_IN_PROGRESS,
      'A generation is already in progress for this conversation',
      details,
    );
  }

  static generationCapacity(details?: Record<string, unknown>): AppError {
    return new AppError(
      409,
      ErrorCode.GENERATION_CAPACITY,
      'Generation capacity has been reached',
      details,
    );
  }

  static contextTooLarge(details?: Record<string, unknown>): AppError {
    return new AppError(
      422,
      ErrorCode.CONTEXT_TOO_LARGE,
      'The conversation exceeds the context budget',
      details,
    );
  }

  static unauthenticated(message = 'Authentication required'): AppError {
    return new AppError(401, ErrorCode.UNAUTHENTICATED, message);
  }

  static forbidden(message = 'Forbidden'): AppError {
    return new AppError(403, ErrorCode.FORBIDDEN, message);
  }

  static csrfInvalid(message = 'CSRF validation failed'): AppError {
    return new AppError(403, ErrorCode.CSRF_INVALID, message);
  }

  static conflict(message = 'Resource conflict'): AppError {
    return new AppError(409, ErrorCode.CONFLICT, message);
  }

  static registrationClosed(): AppError {
    return new AppError(403, ErrorCode.REGISTRATION_CLOSED, 'Registration is closed');
  }

  static rateLimited(): AppError {
    return new AppError(429, ErrorCode.RATE_LIMITED, 'Too many authentication attempts');
  }

  static providerNotFound(message = 'The selected provider is not available'): AppError {
    return new AppError(400, ErrorCode.PROVIDER_NOT_FOUND, message);
  }

  static endpointNotAllowed(message = 'The provider endpoint is not allowed'): AppError {
    return new AppError(400, ErrorCode.ENDPOINT_NOT_ALLOWED, message);
  }

  static internal(message = 'Internal server error', details?: Record<string, unknown>): AppError {
    return new AppError(500, ErrorCode.INTERNAL, message, details);
  }
}
