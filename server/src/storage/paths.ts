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
 * The only module that constructs persistent paths.  Request handlers pass
 * validated UUIDs here; no route ever supplies a filename or directory
 * fragment.  The optional two-argument forms are useful for internal
 * multi-user tests, while the one-argument form always uses LOCAL_USER_ID.
 */
export class StoragePaths {
  readonly dataDir: string;
  readonly localUserId: string;

  constructor(dataDir: string, localUserId: string) {
    if (typeof dataDir !== 'string' || dataDir.length === 0) {
      throw new PathValidationError('DATA_DIR must not be empty');
    }
    assertCanonicalUuid(localUserId, 'LOCAL_USER_ID');
    this.dataDir = path.resolve(dataDir);
    this.localUserId = localUserId;
    this.assertInside(this.dataDir);
    this.assertInside(this.userDirectory(localUserId));
  }

  assertInside(candidate: string): string {
    const resolved = path.resolve(candidate);
    const relative = path.relative(this.dataDir, resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new PathValidationError('Resolved path escapes DATA_DIR');
    }
    return resolved;
  }

  userDirectory(userId: string = this.localUserId): string {
    assertCanonicalUuid(userId, 'user id');
    return this.assertInside(path.join(this.dataDir, userId));
  }

  chatsDirectory(userId: string = this.localUserId): string {
    return this.assertInside(path.join(this.userDirectory(userId), 'chats'));
  }

  indexDirectory(userId: string = this.localUserId): string {
    return this.assertInside(path.join(this.userDirectory(userId), 'index'));
  }

  systemDirectory(): string {
    return this.assertInside(path.join(this.dataDir, '_system'));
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

  tempPathFor(target: string, randomId: string): string {
    const safeTarget = this.assertInside(target);
    assertCanonicalUuid(randomId, 'temporary id');
    return this.assertInside(
      path.join(path.dirname(safeTarget), `.${path.basename(safeTarget)}.${randomId}.tmp`),
    );
  }

  lockKey(conversationId: string, userId: string = this.localUserId): string {
    assertCanonicalUuid(conversationId, 'conversation id');
    assertCanonicalUuid(userId, 'user id');
    return `${userId}/${conversationId}`;
  }
}
