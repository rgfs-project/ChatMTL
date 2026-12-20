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
