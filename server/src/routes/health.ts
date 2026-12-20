import { Router } from 'express';

import { createHealthResponse } from '@shared/health';
import { APP_VERSION } from '@shared/version';

/**
 * GET /api/health — public liveness probe returning { status: "ok", version }.
 * Exposes no environment values, filesystem paths, or dependency versions.
 */
export function createHealthRouter(): Router {
  const router = Router();

  router.get('/api/health', (_req, res) => {
    res.status(200).json(createHealthResponse(APP_VERSION));
  });

  return router;
}
