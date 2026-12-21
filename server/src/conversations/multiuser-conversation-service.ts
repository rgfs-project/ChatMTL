import { isCanonicalUuid, type ConversationSummary } from '@shared/conversation';

import type { UserRegistry } from '../auth/user-registry';
import { AppError } from '../errors/app-error';
import type { Logger } from '../logger';
import {
  ConversationStorage,
  type CreateConversationOptions,
  type StoredConversation,
} from '../storage/conversation-storage';
import { KeyedLock } from '../storage/lock';
import { StoragePaths, type DataPaths } from '../storage/paths';
import type { ConversationRouteService } from './conversation-service';
import { ConversationIndex } from './conversation-index';

interface UserEntry {
  storage: ConversationStorage;
  index: ConversationIndex;
}

export interface MultiUserConversationServiceOptions {
  paths: DataPaths;
  users: UserRegistry;
  logger?: Logger;
  now?: () => number;
  idFactory?: () => string;
}

/**
 * Production ownership façade. No LOCAL_USER_ID or request-selected directory
 * exists here: every engine is derived from a required, canonical account id.
 */
export class MultiUserConversationService implements ConversationRouteService {
  readonly paths: DataPaths;
  private readonly users: UserRegistry;
  private readonly logger: Logger | undefined;
  private readonly now: (() => number) | undefined;
  private readonly idFactory: (() => string) | undefined;
  private readonly entries = new Map<string, UserEntry>();
  private readonly entryLocks = new KeyedLock();
  private initialization: Promise<void> | null = null;

  constructor(options: MultiUserConversationServiceOptions) {
    this.paths = options.paths;
    this.users = options.users;
    this.logger = options.logger;
    this.now = options.now;
    this.idFactory = options.idFactory;
  }

  initialize(): Promise<void> {
    this.initialization ??= (async () => {
      const users = await this.users.listPublicUsers();
      // Sequential startup preserves the Phase 3 global temp/inventory order.
      for (const user of users) await this.entry(user.id);
    })().catch((error: unknown) => {
      this.logger?.error('multiuser conversation startup failed', { err: error });
      throw error;
    });
    return this.initialization;
  }

  get ready(): Promise<void> {
    return this.initialize();
  }

  private lockKey(userId: string): string {
    return `${this.paths.dataDir}\0conversation-entry\0${userId}`;
  }

  private async entry(userId: string): Promise<UserEntry> {
    if (!isCanonicalUuid(userId)) throw AppError.notFound();
    const existing = this.entries.get(userId);
    if (existing !== undefined) return existing;
    return this.entryLocks.runExclusive(this.lockKey(userId), async () => {
      const current = this.entries.get(userId);
      if (current !== undefined) return current;
      // Unknown ids never cause a directory to be created. Disabled accounts
      // remain readable by already-accepted guarded terminal transitions.
      if ((await this.users.getPublicById(userId)) === null) throw AppError.notFound();
      const storage = new ConversationStorage({
        paths: new StoragePaths(this.paths.dataDir, userId),
        logger: this.logger,
        ...(this.now === undefined ? {} : { now: this.now }),
        ...(this.idFactory === undefined ? {} : { idFactory: this.idFactory }),
      });
      const index = new ConversationIndex(storage, { logger: this.logger });
      storage.setIndexInvalidator((id, change) => index.invalidate(id, change));
      await storage.initialize();
      await index.initialize();
      const created = { storage, index };
      this.entries.set(userId, created);
      return created;
    });
  }

  async listUserIds(): Promise<string[]> {
    return (await this.users.listPublicUsers()).map((user) => user.id);
  }

  async listConversations(userId: string): Promise<ConversationSummary[]> {
    return (await this.entry(userId)).index.list();
  }

  async createConversation(
    userId: string,
    options: CreateConversationOptions = {},
  ): Promise<StoredConversation> {
    return (await this.entry(userId)).storage.createConversation(options);
  }

  async readConversation(userId: string, conversationId: string): Promise<StoredConversation> {
    return (await this.entry(userId)).storage.read(conversationId);
  }

  async renameConversation(
    userId: string,
    conversationId: string,
    title: string,
  ): Promise<StoredConversation> {
    return (await this.entry(userId)).storage.renameConversation(conversationId, title);
  }

  async deleteConversation(userId: string, conversationId: string): Promise<void> {
    return (await this.entry(userId)).storage.deleteConversation(conversationId);
  }

  async rebuildIndex(userId: string): Promise<ConversationSummary[]> {
    return (await this.entry(userId)).index.rebuild();
  }

  async storageForUser(userId: string): Promise<ConversationStorage> {
    return (await this.entry(userId)).storage;
  }
}
