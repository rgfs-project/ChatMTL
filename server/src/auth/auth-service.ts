import { createHash, timingSafeEqual } from 'node:crypto';

import type { Request, RequestHandler, Response } from 'express';

import {
  createAuthenticatedSession,
  createRegisterResponse,
  createUnauthenticatedSession,
  type RegistrationMode,
} from '@shared/auth';

import { AppError } from '../errors/app-error';
import { AuthRateLimiter } from './rate-limiter';
import { clearSessionCookie, readSessionCookie, setSessionCookie } from './session-cookie';
import { SessionStore } from './session-store';
import { authenticatedRequest, type AuthMiddleware, type RequestAuth } from './types';
import { UserRegistry } from './user-registry';

export interface AuthServiceOptions {
  users: UserRegistry;
  sessions: SessionStore;
  rateLimiter?: AuthRateLimiter;
  registrationMode: RegistrationMode;
  secureCookie: boolean;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** HTTP-facing authentication, session rotation, and CSRF middleware. */
export class AuthService implements AuthMiddleware {
  readonly users: UserRegistry;
  readonly sessions: SessionStore;
  readonly rateLimiter: AuthRateLimiter;
  readonly registrationMode: RegistrationMode;
  readonly secureCookie: boolean;
  readonly rateLimitLogin: RequestHandler;
  readonly rateLimitRegister: RequestHandler;
  readonly rateLimitPassword: RequestHandler;

  constructor(options: AuthServiceOptions) {
    this.users = options.users;
    this.sessions = options.sessions;
    this.rateLimiter = options.rateLimiter ?? new AuthRateLimiter();
    this.registrationMode = options.registrationMode;
    this.secureCookie = options.secureCookie;
    this.rateLimitLogin = this.rateLimiter.middleware('login');
    this.rateLimitRegister = this.rateLimiter.middleware('register');
    this.rateLimitPassword = this.rateLimiter.middleware('password');
  }

  close(): void {
    this.sessions.close();
    this.rateLimiter.close();
  }

  private async authenticateRequest(req: Request, res: Response): Promise<RequestAuth | null> {
    const token = readSessionCookie(req);
    if (token === null) return null;
    const authenticated = await this.sessions.authenticate(token);
    if (authenticated === null) return null;
    const user = await this.users.getPublicById(authenticated.record.userId);
    if (user === null || user.status !== 'active') {
      await this.sessions.revokeByHash(authenticated.tokenHash);
      return null;
    }
    if (user.updatedAt !== authenticated.record.userUpdatedAt) {
      if (authenticated.record.userRole === 'user' && user.role === 'admin') {
        const rotated = await this.sessions.rotate(token, user);
        if (rotated !== null) {
          setSessionCookie(res, rotated.token, this.secureCookie);
          return {
            user,
            tokenHash: digest(rotated.token).toString('hex'),
            csrfToken: rotated.csrfToken,
          };
        }
      }
      await this.sessions.revokeByHash(authenticated.tokenHash);
      return null;
    }
    return {
      user,
      tokenHash: authenticated.tokenHash,
      csrfToken: authenticated.record.csrfToken,
    };
  }

  readonly requireAuth: RequestHandler = async (req, res, next) => {
    try {
      const auth = await this.authenticateRequest(req, res);
      if (auth === null) {
        clearSessionCookie(res, this.secureCookie);
        next(AppError.unauthenticated());
        return;
      }
      req.auth = auth;
      next();
    } catch (error) {
      next(error);
    }
  };

  readonly requireCsrf: RequestHandler = (req, _res, next) => {
    try {
      const auth = authenticatedRequest(req);
      const supplied = req.get('x-csrf-token');
      if (
        supplied === undefined ||
        digest(supplied).length !== digest(auth.csrfToken).length ||
        !timingSafeEqual(digest(supplied), digest(auth.csrfToken))
      ) {
        next(AppError.csrfInvalid());
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };

  readonly requireSameOrigin: RequestHandler = (req, _res, next) => {
    const origin = req.get('origin');
    const fetchSite = req.get('sec-fetch-site')?.toLowerCase();
    if (fetchSite !== undefined && fetchSite !== 'same-origin') {
      next(AppError.csrfInvalid('Same-origin request required'));
      return;
    }
    if (origin === undefined) {
      if (fetchSite === 'same-origin') {
        next();
        return;
      }
      next(AppError.csrfInvalid('Same-origin request required'));
      return;
    }
    try {
      const expected = new URL(`${req.protocol}://${req.get('host') ?? ''}`).origin;
      if (new URL(origin).origin !== expected) throw new Error('origin mismatch');
      next();
    } catch {
      next(AppError.csrfInvalid('Same-origin request required'));
    }
  };

  readonly registrationModeGuard: RequestHandler = (_req, _res, next) => {
    if (this.registrationMode === 'closed') next(AppError.registrationClosed());
    else next();
  };

  readonly sessionStatus: RequestHandler = async (req, res, next) => {
    try {
      const auth = await this.authenticateRequest(req, res);
      if (auth === null) {
        clearSessionCookie(res, this.secureCookie);
        res.status(200).json(createUnauthenticatedSession(this.registrationMode));
        return;
      }
      req.auth = auth;
      res.status(200).json(
        createAuthenticatedSession({
          user: auth.user,
          csrfToken: auth.csrfToken,
          registrationMode: this.registrationMode,
        }),
      );
    } catch (error) {
      next(error);
    }
  };

  readonly login: RequestHandler = async (req, res, next) => {
    try {
      const result = await this.users.runExclusive(async () => {
        const user = await this.users.authenticateLocked(req.body.username, req.body.password);
        if (user === null) throw AppError.unauthenticated('Invalid username or password');
        const previous = readSessionCookie(req);
        if (previous !== null) await this.sessions.revoke(previous);
        const created = await this.sessions.create(user);
        return { user, created };
      });
      setSessionCookie(res, result.created.token, this.secureCookie);
      res.status(200).json(
        createAuthenticatedSession({
          user: result.user,
          csrfToken: result.created.csrfToken,
          registrationMode: this.registrationMode,
        }),
      );
    } catch (error) {
      next(error);
    }
  };

  /** Open registration deliberately does not create an implicit session. */
  readonly register: RequestHandler = async (req, res, next) => {
    try {
      const user = await this.users.createUser({
        username: req.body.username,
        password: req.body.password,
        role: 'user',
      });
      res.status(201).json(createRegisterResponse(user));
    } catch (error) {
      next(error);
    }
  };

  readonly logout: RequestHandler = async (req, res, next) => {
    try {
      const auth = authenticatedRequest(req);
      await this.sessions.revokeByHash(auth.tokenHash);
      clearSessionCookie(res, this.secureCookie);
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  };

  /** Revoke every old session, then issue one rotated replacement session. */
  readonly changePassword: RequestHandler = async (req, res, next) => {
    try {
      const auth = authenticatedRequest(req);
      const result = await this.users.runExclusive(async () => {
        const user = await this.users.changePasswordLocked(
          auth.user.id,
          req.body.currentPassword,
          req.body.newPassword,
        );
        const created = await this.sessions.create(user);
        return { user, created };
      });
      setSessionCookie(res, result.created.token, this.secureCookie);
      res.status(200).json(
        createAuthenticatedSession({
          user: result.user,
          csrfToken: result.created.csrfToken,
          registrationMode: this.registrationMode,
        }),
      );
    } catch (error) {
      next(error);
    }
  };
}
