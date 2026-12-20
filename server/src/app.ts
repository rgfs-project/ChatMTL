import express, { type Express } from 'express';

import type { Logger } from './logger';
import { createErrorHandler } from './middleware/error-handler';
import { notFoundHandler } from './middleware/not-found';
import { createHealthRouter } from './routes/health';

/** JSON body size limit for all routes (Phase 1 decision: 100kb). */
export const JSON_BODY_LIMIT = '100kb';

/**
 * Builds the Express application. Middleware order matters:
 * body parsing -> routes -> canonical 404 -> canonical error handler.
 * Express 5 forwards rejected async handler promises to the error handler
 * natively; no wrapper libraries are used.
 */
export function createApp(logger: Logger): Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: JSON_BODY_LIMIT }));

  app.use('/api', createHealthRouter());

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
