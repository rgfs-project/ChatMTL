import type {
  GenerationSseEvent,
  GenerationSnapshot,
  ModelInfo,
  PersistentGenerationCreated,
} from '@shared/generation';
import { ErrorCode } from '@shared/errors';

import type { MultiUserConversationService } from '../conversations/multiuser-conversation-service';
import { AppError } from '../errors/app-error';
import type { GenerationObserver, GenerationObservation } from './generation-manager';
import type { PersistentGenerationRouteService } from './generation-service';
import {
  GenerationCapCoordinator,
  PersistentGenerationManager,
  type PersistentGenerationInput,
  type PersistentGenerationManagerOptions,
  type PersistentGenerationRecord,
  type StartPersistentOptions,
} from './persistent-generation-manager';
import { KeyedLock } from '../storage/lock';

export interface MultiUserGenerationServiceOptions extends Omit<
  PersistentGenerationManagerOptions,
  'storage'
> {
  conversations: MultiUserConversationService;
}

/** Owns one isolated persistent engine per explicit account id. */
export class MultiUserGenerationService implements PersistentGenerationRouteService {
  readonly kind = 'persistent' as const;
  readonly coordinator: GenerationCapCoordinator;
  private readonly conversations: MultiUserConversationService;
  private readonly managerOptions: Omit<PersistentGenerationManagerOptions, 'storage'>;
  private readonly managers = new Map<string, PersistentGenerationManager>();
  private readonly managerLocks = new KeyedLock();

  constructor(options: MultiUserGenerationServiceOptions) {
    const { conversations, ...managerOptions } = options;
    this.conversations = conversations;
    this.managerOptions = managerOptions;
    this.coordinator = managerOptions.coordinator ?? new GenerationCapCoordinator();
  }

  async initialize(): Promise<void> {
    await this.conversations.initialize();
  }

  get ready(): Promise<void> {
    return this.initialize();
  }

  private lockKey(userId: string): string {
    return `${this.conversations.paths.dataDir}\0generation-manager\0${userId}`;
  }

  private async managerFor(userId: string): Promise<PersistentGenerationManager> {
    const existing = this.managers.get(userId);
    if (existing !== undefined) return existing;
    try {
      return await this.managerLocks.runExclusive(this.lockKey(userId), async () => {
        const current = this.managers.get(userId);
        if (current !== undefined) return current;
        const storage = await this.conversations.storageForUser(userId);
        const manager = new PersistentGenerationManager({
          ...this.managerOptions,
          storage,
          coordinator: this.coordinator,
        });
        this.managers.set(userId, manager);
        return manager;
      });
    } catch (error) {
      if (error instanceof AppError && error.code === ErrorCode.NOT_FOUND) {
        throw AppError.generationNotFound();
      }
      throw error;
    }
  }

  get size(): number {
    return [...this.managers.values()].reduce((total, manager) => total + manager.size, 0);
  }

  get capacityCount(): number {
    return this.coordinator.count;
  }

  get reservationCount(): number {
    return this.coordinator.reservations.size;
  }

  get maxOutputTokens(): number {
    return this.managerOptions.maxOutputTokens ?? 2_048;
  }

  get defaultContextTokens(): number {
    return this.managerOptions.defaultContextTokens ?? 4_096;
  }

  async listModels(userId: string): Promise<ModelInfo[]> {
    return (await this.managerFor(userId)).listModels();
  }

  async startConversation(
    userId: string,
    input: PersistentGenerationInput,
    options: StartPersistentOptions = {},
  ): Promise<PersistentGenerationCreated> {
    return (await this.managerFor(userId)).startConversation(input, options);
  }

  async getSnapshot(userId: string, generationId: string): Promise<GenerationSnapshot> {
    return (await this.managerFor(userId)).getSnapshot(generationId);
  }

  async observe(
    userId: string,
    generationId: string,
    observer: GenerationObserver,
  ): Promise<GenerationObservation> {
    return (await this.managerFor(userId)).observe(generationId, observer);
  }

  async terminalEvent(userId: string, generationId: string): Promise<GenerationSseEvent> {
    return (await this.managerFor(userId)).terminalEvent(generationId);
  }

  unobserve(userId: string, generationId: string, observer: GenerationObserver): void {
    this.managers.get(userId)?.unobserve(generationId, observer);
  }

  async cancel(userId: string, generationId: string): Promise<GenerationSnapshot> {
    return (await this.managerFor(userId)).cancel(generationId);
  }

  async getRecord(
    userId: string,
    generationId: string,
  ): Promise<Readonly<PersistentGenerationRecord>> {
    return (await this.managerFor(userId)).getRecord(generationId);
  }

  /** Existing engines only; disabling never creates a new user directory. */
  async cancelUser(userId: string): Promise<void> {
    await this.managers.get(userId)?.cancelAll();
  }

  close(): void {
    for (const manager of this.managers.values()) manager.close();
  }

  async closeAsync(): Promise<void> {
    await Promise.all([...this.managers.values()].map((manager) => manager.closeAsync()));
  }
}
