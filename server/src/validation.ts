import type { RequestHandler } from 'express';
import { z } from 'zod';

import { AppError } from './errors/app-error';

/**
 * Request validation convention (INV-02).
 *
 * Every route with a body builds its schema with strictObject() so unknown
 * fields are rejected, then mounts validateBody(schema). Parsed data replaces
 * req.body, so handlers only ever see validated input. Validation failures
 * become canonical VALIDATION errors whose details list field paths and
 * messages only — never values, stack traces, or internals.
 */
export function strictObject<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape);
}

export function validateBody<S extends z.ZodType>(schema: S): RequestHandler {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      next(
        AppError.validation('Request validation failed', {
          issues: result.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        }),
      );
      return;
    }
    req.body = result.data;
    next();
  };
}

/**
 * Rejects requests that supplied a body which express.json() did not parse
 * (for example text/plain), so unparsed bytes can never reach a handler as
 * `undefined` and slip past an optional schema. A genuinely empty request (no
 * Content-Length/Transfer-Encoding body) stays valid for routes such as
 * cancel that legitimately allow no body. Mounted once, after express.json().
 */
export function rejectUnparsedBody(): RequestHandler {
  return (req, _res, next) => {
    if (req.body !== undefined) {
      next();
      return;
    }
    const contentLength = req.headers['content-length'];
    const suppliedBody =
      (contentLength !== undefined && contentLength !== '0') ||
      req.headers['transfer-encoding'] !== undefined;
    if (suppliedBody) {
      next(AppError.validation('Request body must be sent as valid JSON'));
      return;
    }
    next();
  };
}
