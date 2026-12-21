import path from 'node:path';

import { isCanonicalUuid } from '@shared/conversation';

/** A safe-path rejection is deliberately distinct from a filesystem error. */
export class PathValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathValidationError';
  }
}

export function assertCanonicalUuid(value: unknown, label = 'id'): asserts value is string {
  if (!isCanonicalUuid(value)) {
    throw new PathValidationError(`${label} must be a canonical lowercase UUID`);
  }
}

/**
 * Root and system paths. All persistent path construction remains centralized
 * in this module; callers supply only validated UUIDs, fixed filenames, or a
 * validated SHA-256 hex digest.
 */
export class DataPaths {
  readonly dataDir: string;

  constructor(dataDir: string) {
    if (typeof dataDir !== 'string' || dataDir.length === 0) {
      throw new PathValidationError('DATA_DIR must not be empty');
    }
    this.dataDir = path.resolve(dataDir);
    this.assertInside(this.dataDir);
  }

  assertInside(candidate: string): string {
    const resolved = path.resolve(candidate);
    const relative = path.relative(this.dataDir, resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new PathValidationError('Resolved path escapes DATA_DIR');
    }
    return resolved;
  }

  userDirectory(userId: string): string {
    assertCanonicalUuid(userId, 'user id');
    return this.assertInside(path.join(this.dataDir, userId));
  }

  userAccountPath(userId: string): string {
    return this.assertInside(path.join(this.userDirectory(userId), 'user.json'));
  }

  chatsDirectory(userId: string): string {
    return this.assertInside(path.join(this.userDirectory(userId), 'chats'));
  }

  indexDirectory(userId: string): string {
    return this.assertInside(path.join(this.userDirectory(userId), 'index'));
  }

  systemDirectory(): string {
    return this.assertInside(path.join(this.dataDir, '_system'));
  }

  usersIndexPath(): string {
    return this.assertInside(path.join(this.systemDirectory(), 'users.index.json'));
  }

  providersPath(): string {
    return this.assertInside(path.join(this.systemDirectory(), 'providers.json'));
  }

  sessionsDirectory(): string {
    return this.assertInside(path.join(this.systemDirectory(), 'sessions'));
  }

  generationsDirectory(): string {
    return this.assertInside(path.join(this.systemDirectory(), 'generations'));
  }

  generationCheckpointPath(generationId: string): string {
    assertCanonicalUuid(generationId, 'generation id');
    return this.assertInside(path.join(this.generationsDirectory(), `${generationId}.json`));
  }

  generationWalPath(generationId: string): string {
    assertCanonicalUuid(generationId, 'generation id');
    return this.assertInside(path.join(this.generationsDirectory(), `${generationId}.wal.jsonl`));
  }

  sessionPath(tokenHash: string): string {
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) {
      throw new PathValidationError('Session token hash must be lowercase SHA-256 hex');
    }
    return this.assertInside(path.join(this.sessionsDirectory(), `${tokenHash}.json`));
  }

  tempPathFor(target: string, randomId: string): string {
    const safeTarget = this.assertInside(target);
    assertCanonicalUuid(randomId, 'temporary id');
    return this.assertInside(
      path.join(path.dirname(safeTarget), `.${path.basename(safeTarget)}.${randomId}.tmp`),
    );
  }
}

/**
 * Per-user conversation paths retained for the Phase 3 storage engine. The
 * production multi-user façade constructs one engine per explicit session
 * userId; it never constructs this class from request input or LOCAL_USER_ID.
 */
export class StoragePaths extends DataPaths {
  readonly localUserId: string;

  constructor(dataDir: string, localUserId: string) {
    super(dataDir);
    assertCanonicalUuid(localUserId, 'LOCAL_USER_ID');
    this.localUserId = localUserId;
    this.assertInside(this.userDirectory(localUserId));
  }

  override userDirectory(userId: string = this.localUserId): string {
    return super.userDirectory(userId);
  }

  override chatsDirectory(userId: string = this.localUserId): string {
    return super.chatsDirectory(userId);
  }

  override indexDirectory(userId: string = this.localUserId): string {
    return super.indexDirectory(userId);
  }

  conversationPath(conversationId: string): string;
  conversationPath(userId: string, conversationId: string): string;
  conversationPath(first: string, second?: string): string {
    const userId = second === undefined ? this.localUserId : first;
    const conversationId = second === undefined ? first : second;
    assertCanonicalUuid(conversationId, 'conversation id');
    assertCanonicalUuid(userId, 'user id');
    return this.assertInside(path.join(this.chatsDirectory(userId), `${conversationId}.md`));
  }

  conversationPathForUser(userId: string, conversationId: string): string {
    assertCanonicalUuid(userId, 'user id');
    assertCanonicalUuid(conversationId, 'conversation id');
    return this.assertInside(path.join(this.chatsDirectory(userId), `${conversationId}.md`));
  }

  deletionMarkPath(conversationId: string): string;
  deletionMarkPath(userId: string, conversationId: string): string;
  deletionMarkPath(first: string, second?: string): string {
    const userId = second === undefined ? this.localUserId : first;
    const conversationId = second === undefined ? first : second;
    assertCanonicalUuid(conversationId, 'conversation id');
    assertCanonicalUuid(userId, 'user id');
    return this.assertInside(path.join(this.chatsDirectory(userId), `.${conversationId}.deleting`));
  }

  deletionMarkPathForUser(userId: string, conversationId: string): string {
    assertCanonicalUuid(userId, 'user id');
    assertCanonicalUuid(conversationId, 'conversation id');
    return this.assertInside(path.join(this.chatsDirectory(userId), `.${conversationId}.deleting`));
  }

  toolSidecarPath(conversationId: string): string;
  toolSidecarPath(userId: string, conversationId: string): string;
  toolSidecarPath(first: string, second?: string): string {
    const userId = second === undefined ? this.localUserId : first;
    const conversationId = second === undefined ? first : second;
    assertCanonicalUuid(conversationId, 'conversation id');
    assertCanonicalUuid(userId, 'user id');
    return this.assertInside(
      path.join(this.chatsDirectory(userId), `${conversationId}.tools.json`),
    );
  }

  toolSidecarPathForUser(userId: string, conversationId: string): string {
    assertCanonicalUuid(userId, 'user id');
    assertCanonicalUuid(conversationId, 'conversation id');
    return this.assertInside(
      path.join(this.chatsDirectory(userId), `${conversationId}.tools.json`),
    );
  }

  indexPath(userId: string = this.localUserId): string {
    assertCanonicalUuid(userId, 'user id');
    return this.assertInside(path.join(this.indexDirectory(userId), 'chats.json'));
  }

  dirtyMarkerPath(userId: string = this.localUserId): string {
    assertCanonicalUuid(userId, 'user id');
    return this.assertInside(path.join(this.indexDirectory(userId), 'chats.dirty'));
  }

  lockKey(conversationId: string, userId: string = this.localUserId): string {
    assertCanonicalUuid(conversationId, 'conversation id');
    assertCanonicalUuid(userId, 'user id');
    return `${userId}/${conversationId}`;
  }
}
