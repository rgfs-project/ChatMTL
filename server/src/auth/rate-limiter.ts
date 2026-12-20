import type { Request, RequestHandler } from 'express';

import { normalizeUsername } from '@shared/auth';

import { MAX_TIMER_MS } from '../config';
import { AppError } from '../errors/app-error';
import type { Logger } from '../logger';
import { authenticatedRequest } from './types';

export const AUTH_RATE_LIMITS = {
  login: { attempts: 5, windowMs: 15 * 60 * 1000 },
  register: { attempts: 3, windowMs: 60 * 60 * 1000 },
  password: { attempts: 3, windowMs: 60 * 60 * 1000 },
} as const;

export type AuthRateLimitKind = keyof typeof AUTH_RATE_LIMITS;

interface Window {
  count: number;
  resetAt: number;
}

export interface AuthRateLimiterOptions {
  now?: () => number;
  cleanupIntervalMs?: number;
  logger?: Logger;
}

function requestIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

function requestUsername(req: Request): string {
  const value: unknown = req.body?.username;
  return typeof value === 'string' ? normalizeUsername(value) : '<invalid>';
}

/** Basic single-process auth throttling; Phase 12 owns the full strategy. */
export class AuthRateLimiter {
  private readonly now: () => number;
  private readonly logger: Logger | undefined;
  private readonly windows: Record<AuthRateLimitKind, Map<string, Window>> = {
    login: new Map(),
    register: new Map(),
    password: new Map(),
  };
  private readonly cleanupTimer: ReturnType<typeof setInterval>;

  constructor(options: AuthRateLimiterOptions = {}) {
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
    const cleanupIntervalMs = options.cleanupIntervalMs ?? 60_000;
    if (
      !Number.isInteger(cleanupIntervalMs) ||
      cleanupIntervalMs <= 0 ||
      cleanupIntervalMs > MAX_TIMER_MS
    ) {
      throw new TypeError('Invalid auth rate-limit cleanup interval');
    }
    this.cleanupTimer = setInterval(() => {
      try {
        this.cleanup();
      } catch (error) {
        this.logger?.error('auth rate-limit cleanup failed', { err: error });
      }
    }, cleanupIntervalMs);
    this.cleanupTimer.unref?.();
  }

  close(): void {
    clearInterval(this.cleanupTimer);
  }

  get entryCount(): number {
    return Object.values(this.windows).reduce((total, entries) => total + entries.size, 0);
  }

  cleanup(): void {
    const now = this.now();
    for (const entries of Object.values(this.windows)) {
      for (const [key, window] of entries) {
        if (now >= window.resetAt) entries.delete(key);
      }
    }
  }

  private key(kind: AuthRateLimitKind, req: Request): string {
    if (kind === 'login') return `${requestIp(req)}\0${requestUsername(req)}`;
    if (kind === 'register') return requestIp(req);
    return authenticatedRequest(req).user.id;
  }

  middleware(kind: AuthRateLimitKind): RequestHandler {
    return (req, res, next) => {
      const now = this.now();
      if (!Number.isSafeInteger(now) || now < 0) {
        next(new TypeError('Auth rate-limit clock must return non-negative safe-integer ms'));
        return;
      }
      const key = this.key(kind, req);
      const entries = this.windows[kind];
      const limit = AUTH_RATE_LIMITS[kind];
      const current = entries.get(key);
      if (current !== undefined && now < current.resetAt && current.count >= limit.attempts) {
        const retryAfter = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
        res.setHeader('Retry-After', String(retryAfter));
        next(AppError.rateLimited());
        return;
      }
      if (current === undefined || now >= current.resetAt) {
        entries.set(key, { count: 1, resetAt: now + limit.windowMs });
      } else {
        current.count += 1;
      }
      next();
    };
  }
}
