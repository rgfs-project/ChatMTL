import type { ConversationSummary } from '@shared/conversation';

import { AppError } from '../errors/app-error';
import type {
  ConversationStorage,
  CreateConversationOptions,
  StoredConversation,
} from '../storage/conversation-storage';
import type { ConversationIndex } from './conversation-index';

/** All route-facing conversation operations require an explicit owner id. */
export interface ConversationRouteService {
  listConversations(userId: string): Promise<ConversationSummary[]>;
  createConversation(
    userId: string,
    options?: CreateConversationOptions,
  ): Promise<StoredConversation>;
  readConversation(userId: string, conversationId: string): Promise<StoredConversation>;
  renameConversation(
    userId: string,
    conversationId: string,
    title: string,
  ): Promise<StoredConversation>;
  deleteConversation(userId: string, conversationId: string): Promise<void>;
  rebuildIndex(userId: string): Promise<ConversationSummary[]>;
  storageForUser(userId: string): Promise<ConversationStorage>;
}

/** Phase 3 test/legacy adapter; production uses MultiUserConversationService. */
export class SingleUserConversationService implements ConversationRouteService {
  constructor(
    readonly storage: ConversationStorage,
    readonly index: ConversationIndex,
  ) {}

  private assertOwner(userId: string): void {
    if (userId !== this.storage.localUserId) throw AppError.notFound();
  }

  async listConversations(userId: string): Promise<ConversationSummary[]> {
    this.assertOwner(userId);
    return this.index.list();
  }

  async createConversation(
    userId: string,
    options: CreateConversationOptions = {},
  ): Promise<StoredConversation> {
    this.assertOwner(userId);
    return this.storage.createConversation(options);
  }

  async readConversation(userId: string, conversationId: string): Promise<StoredConversation> {
    this.assertOwner(userId);
    return this.storage.read(conversationId);
  }

  async renameConversation(
    userId: string,
    conversationId: string,
    title: string,
  ): Promise<StoredConversation> {
    this.assertOwner(userId);
    return this.storage.renameConversation(conversationId, title);
  }

  async deleteConversation(userId: string, conversationId: string): Promise<void> {
    this.assertOwner(userId);
    return this.storage.deleteConversation(conversationId);
  }

  async rebuildIndex(userId: string): Promise<ConversationSummary[]> {
    this.assertOwner(userId);
    return this.index.rebuild();
  }

  async storageForUser(userId: string): Promise<ConversationStorage> {
    this.assertOwner(userId);
    return this.storage;
  }
}
