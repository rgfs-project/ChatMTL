import { createHash, randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';

import { z } from 'zod';

import type { PublicUser } from '@shared/auth';
import { isCanonicalUuid } from '@shared/conversation';
import { isValidTimestamp } from '@shared/conversation-format';

import { MAX_TIMER_MS } from '../config';
import { AppError } from '../errors/app-error';
import type { Logger } from '../logger';
import { atomicWriteFile, removeFile } from '../storage/atomic';
import { ensureDirectory } from '../storage/directory';
import { KeyedLock } from '../storage/lock';
import type { DataPaths } from '../storage/paths';

const SESSION_FILE = /^([0-9a-f]{64})\.json$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const sessionRecordSchema = z.strictObject({
  version: z.literal(1),
  userId: z.string().refine(isCanonicalUuid),
  userRole: z.enum(['user', 'admin']),
  userUpdatedAt: z.string().refine(isValidTimestamp),
  csrfToken: z.string().regex(TOKEN),
  createdAt: z.number().int().nonnegative().safe(),
  lastSeenAt: z.number().int().nonnegative().safe(),
  absoluteExpiresAt: z.number().int().nonnegative().safe(),
});

type SessionRecord = z.infer<typeof sessionRecordSchema>;

export interface AuthenticatedSessionRecord {
  tokenHash: string;
  record: SessionRecord;
}

export interface CreatedSession {
  token: string;
  csrfToken: string;
  record: SessionRecord;
}

export interface SessionStoreOptions {
  paths: DataPaths;
  absoluteTtlMs: number;
  idleTtlMs: number;
  logger?: Logger;
  now?: () => number;
  cleanupIntervalMs?: number;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: unknown })?.code as string | undefined;
}

function validNow(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('Session clock must return non-negative safe-integer milliseconds');
  }
}

/** Filesystem-backed disposable sessions; only SHA-256(token) names records. */
export class SessionStore {
  private static readonly sessionLocks = new KeyedLock();

  readonly paths: DataPaths;
  private readonly absoluteTtlMs: number;
  private readonly idleTtlMs: number;
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly cleanupIntervalMs: number;
  private initialization: Promise<void> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: SessionStoreOptions) {
    if (
      !Number.isInteger(options.absoluteTtlMs) ||
      options.absoluteTtlMs <= 0 ||
      options.absoluteTtlMs > MAX_TIMER_MS ||
      !Number.isInteger(options.idleTtlMs) ||
      options.idleTtlMs <= 0 ||
      options.idleTtlMs > MAX_TIMER_MS
    ) {
      throw new TypeError('Invalid session lifetime');
    }
    this.paths = options.paths;
    this.absoluteTtlMs = options.absoluteTtlMs;
    this.idleTtlMs = options.idleTtlMs;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.cleanupIntervalMs = options.cleanupIntervalMs ?? 900_000;
    if (
      !Number.isInteger(this.cleanupIntervalMs) ||
      this.cleanupIntervalMs <= 0 ||
      this.cleanupIntervalMs > MAX_TIMER_MS
    ) {
      throw new TypeError('Invalid session cleanup interval');
    }
  }

  initialize(): Promise<void> {
    this.initialization ??= (async () => {
      await ensureDirectory(this.paths.dataDir);
      await ensureDirectory(this.paths.sessionsDirectory());
      await this.cleanupExpiredFiles();
      this.cleanupTimer = setInterval(() => {
        void this.cleanupExpiredFiles().catch((error: unknown) => {
          this.logger?.error('session cleanup failed', { err: error });
        });
      }, this.cleanupIntervalMs);
      this.cleanupTimer.unref?.();
    })().catch((error: unknown) => {
      this.logger?.error('session store startup failed', { err: error });
      throw error;
    });
    return this.initialization;
  }

  get ready(): Promise<void> {
    return this.initialize();
  }

  close(): void {
    if (this.cleanupTimer !== null) clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
  }

  private lockKey(tokenHash: string): string {
    return `${this.paths.dataDir}\0session\0${tokenHash}`;
  }

  private async readRecord(tokenHash: string): Promise<SessionRecord | null | 'invalid'> {
    const target = this.paths.sessionPath(tokenHash);
    let raw: string;
    try {
      raw = await readFile(target, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
    try {
      const parsed = sessionRecordSchema.safeParse(JSON.parse(raw) as unknown);
      return parsed.success ? parsed.data : 'invalid';
    } catch {
      return 'invalid';
    }
  }

  private expired(record: SessionRecord, now: number): boolean {
    return now >= record.absoluteExpiresAt || now >= record.lastSeenAt + this.idleTtlMs;
  }

  private async writeRecord(tokenHash: string, record: SessionRecord): Promise<void> {
    await atomicWriteFile(
      this.paths,
      this.paths.sessionPath(tokenHash),
      `${JSON.stringify(record, null, 2)}\n`,
    );
  }

  async create(user: PublicUser): Promise<CreatedSession> {
    await this.initialize();
    if (user.status !== 'active') throw AppError.unauthenticated();
    const token = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const now = this.now();
    validNow(now);
    const absoluteExpiresAt = now + this.absoluteTtlMs;
    validNow(absoluteExpiresAt);
    const record: SessionRecord = {
      version: 1,
      userId: user.id,
      userRole: user.role,
      userUpdatedAt: user.updatedAt,
      csrfToken,
      createdAt: now,
      lastSeenAt: now,
      absoluteExpiresAt,
    };
    await SessionStore.sessionLocks.runExclusive(this.lockKey(tokenHash), async () => {
      await this.writeRecord(tokenHash, record);
    });
    return { token, csrfToken, record };
  }

  /**
   * Rotate a promoted user's session token without changing its CSRF secret or
   * absolute expiry. The old token is removed before the replacement is returned.
   */
  async rotate(token: string, user: PublicUser): Promise<CreatedSession | null> {
    await this.initialize();
    if (!TOKEN.test(token)) return null;
    if (user.status !== 'active') throw AppError.unauthenticated();
    const oldHash = hashToken(token);
    const replacement = randomBytes(32).toString('base64url');
    const newHash = hashToken(replacement);
    if (newHash === oldHash) throw new Error('Session token rotation collision');
    const now = this.now();
    validNow(now);
    const firstHash = oldHash < newHash ? oldHash : newHash;
    const secondHash = oldHash < newHash ? newHash : oldHash;
    return SessionStore.sessionLocks.runExclusive(this.lockKey(firstHash), () =>
      SessionStore.sessionLocks.runExclusive(this.lockKey(secondHash), async () => {
        const record = await this.readRecord(oldHash);
        if (record === null) return null;
        if (
          record === 'invalid' ||
          this.expired(record, now) ||
          record.userId !== user.id ||
          record.userRole !== 'user' ||
          user.role !== 'admin'
        ) {
          await removeFile(this.paths, this.paths.sessionPath(oldHash));
          return null;
        }
        const rotated: SessionRecord = {
          ...record,
          userRole: user.role,
          userUpdatedAt: user.updatedAt,
          lastSeenAt: now,
        };
        await this.writeRecord(newHash, rotated);
        try {
          await removeFile(this.paths, this.paths.sessionPath(oldHash));
        } catch (error) {
          await removeFile(this.paths, this.paths.sessionPath(newHash)).catch(() => undefined);
          throw error;
        }
        return { token: replacement, csrfToken: record.csrfToken, record: rotated };
      }),
    );
  }

  /** Validates expiry and slides only the idle timestamp, never absolute expiry. */
  async authenticate(token: string): Promise<AuthenticatedSessionRecord | null> {
    await this.initialize();
    if (!TOKEN.test(token)) return null;
    const tokenHash = hashToken(token);
    return SessionStore.sessionLocks.runExclusive(this.lockKey(tokenHash), async () => {
      const record = await this.readRecord(tokenHash);
      if (record === null) return null;
      const now = this.now();
      validNow(now);
      if (record === 'invalid' || this.expired(record, now)) {
        await removeFile(this.paths, this.paths.sessionPath(tokenHash));
        return null;
      }
      const touched = { ...record, lastSeenAt: now };
      await this.writeRecord(tokenHash, touched);
      return { tokenHash, record: touched };
    });
  }

  async revoke(token: string): Promise<void> {
    if (!TOKEN.test(token)) return;
    await this.revokeByHash(hashToken(token));
  }

  async revokeByHash(tokenHash: string): Promise<void> {
    await this.initialize();
    if (!SHA256.test(tokenHash)) return;
    await SessionStore.sessionLocks.runExclusive(this.lockKey(tokenHash), async () => {
      await removeFile(this.paths, this.paths.sessionPath(tokenHash));
    });
  }

  async revokeAllUser(userId: string): Promise<void> {
    await this.initialize();
    const entries = await readdir(this.paths.sessionsDirectory(), { withFileTypes: true });
    for (const entry of entries) {
      const match = SESSION_FILE.exec(entry.name);
      const tokenHash = match?.[1];
      if (tokenHash === undefined || !entry.isFile()) continue;
      await SessionStore.sessionLocks.runExclusive(this.lockKey(tokenHash), async () => {
        const record = await this.readRecord(tokenHash);
        if (record !== null && record !== 'invalid' && record.userId === userId) {
          await removeFile(this.paths, this.paths.sessionPath(tokenHash));
        }
      });
    }
  }

  async cleanupExpired(): Promise<void> {
    await this.initialize();
    await this.cleanupExpiredFiles();
  }

  private async cleanupExpiredFiles(): Promise<void> {
    const entries = await readdir(this.paths.sessionsDirectory(), { withFileTypes: true });
    const now = this.now();
    validNow(now);
    for (const entry of entries) {
      const match = SESSION_FILE.exec(entry.name);
      const tokenHash = match?.[1];
      if (tokenHash === undefined || !entry.isFile()) continue;
      await SessionStore.sessionLocks.runExclusive(this.lockKey(tokenHash), async () => {
        const record = await this.readRecord(tokenHash);
        if (record === null) return;
        if (record === 'invalid' || this.expired(record, now)) {
          await removeFile(this.paths, this.paths.sessionPath(tokenHash));
        }
      });
    }
  }
}
