import type { ErrorRequestHandler } from 'express';

import { createErrorBody, ErrorCode } from '@shared/errors';

import { AppError } from '../errors/app-error';
import type { Logger } from '../logger';

interface HttpErrorLike {
  status?: number;
  statusCode?: number;
  type?: string;
}

interface BodyParserErrorMapping {
  status: number;
  code: ErrorCode;
  message: string;
}

function asHttpError(err: unknown): HttpErrorLike | null {
  if (typeof err !== 'object' || err === null) {
    return null;
  }
  const candidate = err as HttpErrorLike;
  return typeof candidate.status === 'number' || typeof candidate.statusCode === 'number'
    ? candidate
    : null;
}

// Only Phase 1 codes are used here. In particular, charset/encoding failures
// remain VALIDATION until the later UNSUPPORTED_MEDIA_TYPE code is introduced.
// Unknown errors, including unrecognized HTTP statuses, fall through to the
// logged INTERNAL response instead of being flattened into a generic 400.
const BODY_PARSER_ERROR_MAPPINGS: ReadonlyMap<string, BodyParserErrorMapping> = new Map([
  [
    'entity.too.large',
    {
      status: 413,
      code: ErrorCode.PAYLOAD_TOO_LARGE,
      message: 'Request body too large',
    },
  ],
  [
    'entity.parse.failed',
    {
      status: 400,
      code: ErrorCode.VALIDATION,
      message: 'Request body must be valid JSON',
    },
  ],
  [
    'charset.unsupported',
    {
      status: 400,
      code: ErrorCode.VALIDATION,
      message: 'Request body must use a supported UTF charset, such as UTF-8',
    },
  ],
  [
    'encoding.unsupported',
    {
      status: 400,
      code: ErrorCode.VALIDATION,
      message: 'Request body content encoding is not supported',
    },
  ],
  [
    'request.aborted',
    {
      status: 400,
      code: ErrorCode.VALIDATION,
      message: 'Request body was incomplete',
    },
  ],
  [
    'request.size.invalid',
    {
      status: 400,
      code: ErrorCode.VALIDATION,
      message: 'Request body length did not match Content-Length',
    },
  ],
]);

/**
 * Canonical error middleware (INV-01).
 *
 * Every error leaves the process as { error: { code, message, details? } }.
 * Unhandled errors become INTERNAL with no internals exposed; the real error
 * is logged server-side only. Known body-parser failures are mapped explicitly
 * to the Phase 1 codes without exposing parser messages or request bodies.
 */
export interface ErrorHandlerOptions {
  /** Adds definite pre-append metadata only to the Phase 3 generation POST. */
  persistentGenerationPost?: boolean;
}

export function createErrorHandler(
  logger: Logger,
  options: ErrorHandlerOptions = {},
): ErrorRequestHandler {
  return (err: unknown, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const persistentGenerationPost =
      options.persistentGenerationPost === true &&
      req.method === 'POST' &&
      req.originalUrl.split('?', 1)[0] === '/api/generations';
    const persistenceDetails = (
      details: Record<string, unknown> | undefined,
    ): Record<string, unknown> | undefined =>
      persistentGenerationPost && details?.persistence === undefined
        ? { ...details, persistence: 'none' }
        : details;

    if (err instanceof AppError) {
      res
        .status(err.status)
        .json(createErrorBody(err.code, err.message, persistenceDetails(err.details)));
      return;
    }

    const httpError = asHttpError(err);
    const bodyParserMapping =
      httpError?.type === undefined ? undefined : BODY_PARSER_ERROR_MAPPINGS.get(httpError.type);
    if (bodyParserMapping !== undefined) {
      res
        .status(bodyParserMapping.status)
        .json(
          createErrorBody(
            bodyParserMapping.code,
            bodyParserMapping.message,
            persistenceDetails(undefined),
          ),
        );
      return;
    }

    logger.error('unhandled error', { err, method: req.method, path: req.path });
    res.status(500).json(createErrorBody(ErrorCode.INTERNAL, 'Internal server error'));
  };
}
