import type { ErrorRequestHandler } from 'express';

import { createErrorBody, ErrorCode } from '@shared/errors';

import { AppError } from '../errors/app-error';
import type { Logger } from '../logger';

interface HttpErrorLike {
  status?: number;
  statusCode?: number;
  type?: string;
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

/**
 * Canonical error middleware (INV-01).
 *
 * Every error leaves the process as { error: { code, message, details? } }.
 * Unhandled errors become INTERNAL with no internals exposed; the real error
 * is logged server-side only. Body-parser failures (malformed JSON, oversized
 * bodies) are mapped explicitly to the Phase 1 codes.
 */
export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (err: unknown, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    if (err instanceof AppError) {
      res.status(err.status).json(createErrorBody(err.code, err.message, err.details));
      return;
    }

    const httpError = asHttpError(err);
    if (httpError !== null) {
      const status = httpError.status ?? httpError.statusCode ?? 500;
      if (status === 413 || httpError.type === 'entity.too.large') {
        res
          .status(413)
          .json(createErrorBody(ErrorCode.PAYLOAD_TOO_LARGE, 'Request body too large'));
        return;
      }
      if (httpError.type === 'entity.parse.failed') {
        res
          .status(400)
          .json(createErrorBody(ErrorCode.VALIDATION, 'Request body must be valid JSON'));
        return;
      }
      if (status >= 400 && status < 500) {
        res.status(400).json(createErrorBody(ErrorCode.VALIDATION, 'Request body is invalid'));
        return;
      }
    }

    logger.error('unhandled error', { err, method: req.method, path: req.path });
    res.status(500).json(createErrorBody(ErrorCode.INTERNAL, 'Internal server error'));
  };
}
