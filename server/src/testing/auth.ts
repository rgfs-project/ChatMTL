import { createHash } from 'node:crypto';

import type { RequestHandler } from 'express';

import type { PublicUser } from '@shared/auth';

import type { PasswordHasher } from '../auth/user-registry';
import type { AuthMiddleware } from '../auth/types';

/** Fast test double only; production always uses Argon2PasswordHasher. */
export class FastPasswordHasher implements PasswordHasher {
  async hash(password: string): Promise<string> {
    return `test$${createHash('sha256').update(password).digest('hex')}`;
  }

  async verify(passwordHash: string, password: string): Promise<boolean> {
    return passwordHash === (await this.hash(password));
  }
}

/**
 * Explicit legacy-test wiring with a constant server-side identity. Never use
 * in production composition; real route-inventory tests use AuthService.
 */
export function createTestAuthMiddleware(user: PublicUser): AuthMiddleware {
  const requireAuth: RequestHandler = (req, _res, next) => {
    req.auth = { user, tokenHash: '0'.repeat(64), csrfToken: 'test-csrf' };
    next();
  };
  const requireCsrf: RequestHandler = (_req, _res, next) => next();
  const requireSameOrigin: RequestHandler = (_req, _res, next) => next();
  return { requireAuth, requireCsrf, requireSameOrigin };
}
