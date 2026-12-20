import { Router } from 'express';
import { z } from 'zod';

import { isValidPassword, isValidUsername } from '@shared/auth';

import type { AuthService } from '../auth/auth-service';
import { strictObject, validateBody } from '../validation';

export const loginBodySchema = strictObject({
  username: z.string().refine(isValidUsername, 'Invalid username'),
  password: z.string().refine(isValidPassword, 'Invalid password'),
});

export const registerBodySchema = loginBodySchema;

export const changePasswordBodySchema = strictObject({
  currentPassword: z.string().refine(isValidPassword, 'Invalid current password'),
  newPassword: z.string().refine(isValidPassword, 'Invalid new password'),
});

export const emptyAuthBodySchema = z.strictObject({}).optional();

/** Only login, registration, and session status are public auth routes. */
export function createAuthRouter(auth: AuthService): Router {
  const router = Router();

  router.post(
    '/api/auth/login',
    auth.rateLimitLogin,
    auth.requireSameOrigin,
    validateBody(loginBodySchema),
    auth.login,
  );
  router.post(
    '/api/auth/register',
    auth.rateLimitRegister,
    auth.registrationModeGuard,
    auth.requireSameOrigin,
    validateBody(registerBodySchema),
    auth.register,
  );
  router.get('/api/auth/session', auth.sessionStatus);
  router.post(
    '/api/auth/logout',
    auth.requireAuth,
    auth.requireCsrf,
    validateBody(emptyAuthBodySchema),
    auth.logout,
  );
  router.post(
    '/api/auth/password',
    auth.requireAuth,
    auth.requireCsrf,
    auth.rateLimitPassword,
    validateBody(changePasswordBodySchema),
    auth.changePassword,
  );

  return router;
}
