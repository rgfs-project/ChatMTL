import type { Request, RequestHandler } from 'express';

import type { PublicUser } from '@shared/auth';

import { AppError } from '../errors/app-error';

export interface RequestAuth {
  user: PublicUser;
  tokenHash: string;
  csrfToken: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    /** Set only by trusted server-side authentication middleware. */
    auth?: RequestAuth;
  }
}

export interface AuthMiddleware {
  requireAuth: RequestHandler;
  requireCsrf: RequestHandler;
  requireSameOrigin: RequestHandler;
}

export function authenticatedRequest(req: Request): RequestAuth {
  if (req.auth === undefined) throw AppError.unauthenticated();
  return req.auth;
}
