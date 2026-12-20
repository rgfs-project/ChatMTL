import type { RequestHandler } from 'express';

import { createErrorBody, ErrorCode } from '@shared/errors';

/**
 * Canonical 404 for unmatched routes (INV-01). The message is deliberately
 * generic so it never reveals whether a resource exists.
 */
export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json(createErrorBody(ErrorCode.NOT_FOUND, 'Not found'));
};
