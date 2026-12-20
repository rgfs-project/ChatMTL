import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';

import { argon2id, hash, verify } from 'argon2';
import { z } from 'zod';

import {
  createPublicUser,
  isCanonicalUsername,
  isValidPassword,
  isValidUsername,
  normalizeUsername,
  type PublicUser,
  type UserRole,
  type UserStatus,
} from '@shared/auth';
import { isCanonicalUuid } from '@shared/conversation';
import { isValidTimestamp } from '@shared/conversation-format';

import { AppError } from '../errors/app-error';
import type { Logger } from '../logger';
import { atomicWriteFile } from '../storage/atomic';
import { ensureDirectory } from '../storage/directory';
import { KeyedLock } from '../storage/lock';
import { DataPaths } from '../storage/paths';

interface UserRecord {
  id: string;
  username: string;
  role: UserRole;
  status: UserStatus;
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
}

const userRecordSchema = z.strictObject({
  id: z.string().refine(isCanonicalUuid),
  username: z.string().refine(isCanonicalUsername),
  role: z.enum(['user', 'admin']),
  status: z.enum(['active', 'disabled']),
  passwordHash: z.string().min(1).max(512),
  createdAt: z.string().refine(isValidTimestamp),
  updatedAt: z.string().refine(isValidTimestamp),
});

const UUID_DIRECTORY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const usersIndexSchema = z.record(
  z.string().refine(isCanonicalUsername),
  z.string().refine(isCanonicalUuid),
);

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(passwordHash: string, password: string): Promise<boolean>;
}

/** Maintained Argon2id implementation; no password cryptography is local. */
export class Argon2PasswordHasher implements PasswordHasher {
  async hash(password: string): Promise<string> {
    return hash(password, { type: argon2id });
  }

  async verify(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await verify(passwordHash, password);
    } catch {
      return false;
    }
  }
}

export interface UserChange {
  kind: 'role' | 'status' | 'password';
  previous: PublicUser;
  current: PublicUser;
}

/** Promotion rotates the presented session on its next request; other changes revoke. */
export function isPromotion(change: UserChange): boolean {
  return (
    change.kind === 'role' &&
    change.previous.status === 'active' &&
    change.current.status === 'active' &&
    change.previous.role === 'user' &&
    change.current.role === 'admin'
  );
}

export interface UserRegistryOptions {
  paths: DataPaths;
  logger?: Logger;
  now?: () => number;
  idFactory?: () => string;
  passwordHasher?: PasswordHasher;
  onPrivilegeChange?: (change: UserChange) => Promise<void> | void;
}

export interface CreateUserInput {
  username: string;
  password: string;
  role?: UserRole;
  /** Explicit LOCAL_USER_ID adoption is the only caller-provided id path. */
  id?: string;
  adoptExistingDirectory?: boolean;
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: unknown })?.code as string | undefined;
}

function publicUser(record: UserRecord): PublicUser {
  return createPublicUser({
    id: record.id,
    username: record.username,
    role: record.role,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });
}

function isoTimestamp(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('User registry clock must return non-negative safe-integer milliseconds');
  }
  const timestamp = new Date(value).toISOString();
  if (!isValidTimestamp(timestamp)) throw new TypeError('User registry produced an invalid time');
  return timestamp;
}

function nextTimestamp(previous: string, now: () => number): string {
  const candidate = isoTimestamp(now());
  if (candidate > previous) return candidate;
  const incremented = new Date(Date.parse(previous) + 1).toISOString();
  if (!isValidTimestamp(incremented)) throw new TypeError('User timestamp overflow');
  return incremented;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Canonical per-user accounts plus a derived case-insensitive username index.
 * The static lock also serializes separate registry instances in this process.
 */
export class UserRegistry {
  private static readonly registryLocks = new KeyedLock();

  readonly paths: DataPaths;
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly passwordHasher: PasswordHasher;
  private onPrivilegeChange: UserRegistryOptions['onPrivilegeChange'];
  private usernameToId = new Map<string, string>();
  private initialization: Promise<void> | null = null;

  constructor(options: UserRegistryOptions) {
    this.paths = options.paths;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    this.passwordHasher = options.passwordHasher ?? new Argon2PasswordHasher();
    this.onPrivilegeChange = options.onPrivilegeChange;
  }

  setPrivilegeChangeHandler(handler: UserRegistryOptions['onPrivilegeChange']): void {
    this.onPrivilegeChange = handler;
  }

  private get lockKey(): string {
    return `${this.paths.dataDir}\0user-registry`;
  }

  /** Used only to make login/password-change plus session rotation atomic. */
  async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    await this.initialize();
    return UserRegistry.registryLocks.runExclusive(this.lockKey, operation);
  }

  initialize(): Promise<void> {
    this.initialization ??= UserRegistry.registryLocks
      .runExclusive(this.lockKey, async () => {
        await ensureDirectory(this.paths.dataDir);
        await ensureDirectory(this.paths.systemDirectory());
        const records = await this.loadCanonicalRecords();
        await this.writeDerivedIndex(records);
      })
      .catch((error: unknown) => {
        this.logger?.error('user registry startup failed', { err: error });
        throw error;
      });
    return this.initialization;
  }

  get ready(): Promise<void> {
    return this.initialize();
  }

  private async readRecord(userId: string): Promise<UserRecord | null> {
    const target = this.paths.userAccountPath(userId);
    let raw: string;
    try {
      raw = await readFile(target, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      throw new Error('Canonical user record is not valid JSON');
    }
    const parsed = userRecordSchema.safeParse(value);
    if (!parsed.success || parsed.data.id !== userId) {
      throw new Error('Canonical user record failed strict validation');
    }
    return parsed.data;
  }

  private async loadCanonicalRecords(): Promise<Map<string, UserRecord>> {
    const records = new Map<string, UserRecord>();
    const usernames = new Map<string, string>();
    const entries = await readdir(this.paths.dataDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '_system' || entry.name === '.gitkeep') continue;
      if (!UUID_DIRECTORY.test(entry.name)) {
        this.logger?.warn('ignored unknown top-level data entry', { entry: entry.name });
        continue;
      }
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        this.logger?.warn('ignored non-directory user entry', { entry: entry.name });
        continue;
      }
      const record = await this.readRecord(entry.name);
      // A Phase 3 directory without user.json is deliberately left unowned.
      if (record === null) {
        this.logger?.info('ignored unowned legacy user directory', { userId: entry.name });
        continue;
      }
      const normalized = normalizeUsername(record.username);
      if (usernames.has(normalized)) {
        throw new Error('Duplicate case-insensitive username in canonical accounts');
      }
      usernames.set(normalized, record.id);
      records.set(record.id, record);
    }
    return records;
  }

  private async writeDerivedIndex(records: ReadonlyMap<string, UserRecord>): Promise<void> {
    const index: Record<string, string> = {};
    const ordered = [...records.values()].sort((left, right) =>
      left.username.localeCompare(right.username),
    );
    for (const record of ordered) index[record.username] = record.id;
    await ensureDirectory(this.paths.systemDirectory());
    await atomicWriteFile(
      this.paths,
      this.paths.usersIndexPath(),
      `${JSON.stringify(index, null, 2)}\n`,
    );
    this.usernameToId = new Map(ordered.map((record) => [record.username, record.id]));
  }

  /** Refresh the derived hint from disk; missing/invalid data is rebuilt. */
  private async ensureDerivedIndexLocked(): Promise<void> {
    let raw: string | null = null;
    try {
      raw = await readFile(this.paths.usersIndexPath(), 'utf8');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    if (raw !== null) {
      try {
        const parsed = usersIndexSchema.safeParse(JSON.parse(raw) as unknown);
        if (parsed.success) {
          this.usernameToId = new Map(Object.entries(parsed.data));
          return;
        }
      } catch {
        // A derived file is never canonical evidence; rebuild it below.
      }
    }
    await this.writeDerivedIndex(await this.loadCanonicalRecords());
  }

  async rebuildIndex(): Promise<void> {
    await this.runExclusive(async () => {
      await this.writeDerivedIndex(await this.loadCanonicalRecords());
    });
  }

  async listPublicUsers(): Promise<PublicUser[]> {
    await this.initialize();
    const records = await this.loadCanonicalRecords();
    return [...records.values()]
      .map(publicUser)
      .sort((left, right) => left.username.localeCompare(right.username));
  }

  /** Fresh canonical read on every call; no role/status cache is served. */
  async getPublicById(userId: string): Promise<PublicUser | null> {
    await this.initialize();
    const record = await this.readRecord(userId);
    return record === null ? null : publicUser(record);
  }

  async getActivePublicById(userId: string): Promise<PublicUser | null> {
    const user = await this.getPublicById(userId);
    return user?.status === 'active' ? user : null;
  }

  async createUser(input: CreateUserInput): Promise<PublicUser> {
    if (!isValidUsername(input.username)) {
      throw AppError.validation('Username must be 3–32 characters using [a-z0-9_.-]');
    }
    if (!isValidPassword(input.password)) {
      throw AppError.validation('Password must contain 1–128 characters');
    }
    const username = normalizeUsername(input.username);
    const id = input.id ?? this.idFactory();
    if (!isCanonicalUuid(id)) throw AppError.validation('Invalid user id');
    const passwordHash = await this.passwordHasher.hash(input.password);
    if (passwordHash.length === 0 || passwordHash.length > 512) {
      throw new Error('Password hasher returned an invalid digest');
    }
    return this.runExclusive(async () => {
      const records = await this.loadCanonicalRecords();
      const usernameTaken = [...records.values()].some(
        (record) => normalizeUsername(record.username) === username,
      );
      if (records.has(id) || usernameTaken) {
        throw AppError.conflict('Username or user id is already registered');
      }
      const directoryExists = await pathExists(this.paths.userDirectory(id));
      if (directoryExists && input.adoptExistingDirectory !== true) {
        throw AppError.conflict('User directory already exists');
      }
      const timestamp = isoTimestamp(this.now());
      const record: UserRecord = {
        id,
        username,
        role: input.role ?? 'user',
        status: 'active',
        passwordHash,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      await ensureDirectory(this.paths.userDirectory(id));
      await ensureDirectory(this.paths.chatsDirectory(id));
      await ensureDirectory(this.paths.indexDirectory(id));
      await atomicWriteFile(
        this.paths,
        this.paths.userAccountPath(id),
        `${JSON.stringify(record, null, 2)}\n`,
      );
      records.set(id, record);
      await this.writeDerivedIndex(records);
      return publicUser(record);
    });
  }

  /** Internal lock-held login primitive used by AuthService's rotation critical section. */
  async authenticateLocked(usernameInput: string, password: string): Promise<PublicUser | null> {
    if (!isValidUsername(usernameInput) || !isValidPassword(password)) return null;
    const username = normalizeUsername(usernameInput);
    await this.ensureDerivedIndexLocked();
    const userId = this.usernameToId.get(username);
    if (userId === undefined) return null;
    const record = await this.readRecord(userId);
    if (record === null || normalizeUsername(record.username) !== username) return null;
    const valid = await this.passwordHasher.verify(record.passwordHash, password);
    if (!valid || record.status !== 'active') return null;
    return publicUser(record);
  }

  async authenticate(username: string, password: string): Promise<PublicUser | null> {
    return this.runExclusive(() => this.authenticateLocked(username, password));
  }

  /** Internal lock-held password mutation; all old sessions are revoked by the hook. */
  async changePasswordLocked(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<PublicUser> {
    if (!isValidPassword(currentPassword) || !isValidPassword(newPassword)) {
      throw AppError.validation('Password must contain 1–128 characters');
    }
    const record = await this.readRecord(userId);
    if (record === null || record.status !== 'active') throw AppError.unauthenticated();
    if (!(await this.passwordHasher.verify(record.passwordHash, currentPassword))) {
      throw AppError.forbidden('Current password is incorrect');
    }
    const previous = publicUser(record);
    const next: UserRecord = {
      ...record,
      passwordHash: await this.passwordHasher.hash(newPassword),
      updatedAt: nextTimestamp(record.updatedAt, this.now),
    };
    await atomicWriteFile(
      this.paths,
      this.paths.userAccountPath(userId),
      `${JSON.stringify(next, null, 2)}\n`,
    );
    const current = publicUser(next);
    await this.onPrivilegeChange?.({ kind: 'password', previous, current });
    return current;
  }

  async setRole(userId: string, role: UserRole): Promise<PublicUser> {
    return this.runExclusive(async () => {
      const record = await this.readRecord(userId);
      if (record === null) throw AppError.notFound('User not found');
      if (record.role === role) return publicUser(record);
      const previous = publicUser(record);
      const next: UserRecord = {
        ...record,
        role,
        updatedAt: nextTimestamp(record.updatedAt, this.now),
      };
      await atomicWriteFile(
        this.paths,
        this.paths.userAccountPath(userId),
        `${JSON.stringify(next, null, 2)}\n`,
      );
      const current = publicUser(next);
      await this.onPrivilegeChange?.({ kind: 'role', previous, current });
      return current;
    });
  }

  /** Test-only/admin-service primitive; no Phase 4 admin HTTP route is mounted. */
  async setStatus(userId: string, status: UserStatus): Promise<PublicUser> {
    return this.runExclusive(async () => {
      const record = await this.readRecord(userId);
      if (record === null) throw AppError.notFound('User not found');
      const previous = publicUser(record);
      const next: UserRecord = {
        ...record,
        status,
        updatedAt: nextTimestamp(record.updatedAt, this.now),
      };
      await atomicWriteFile(
        this.paths,
        this.paths.userAccountPath(userId),
        `${JSON.stringify(next, null, 2)}\n`,
      );
      const current = publicUser(next);
      await this.onPrivilegeChange?.({ kind: 'status', previous, current });
      return current;
    });
  }
}
