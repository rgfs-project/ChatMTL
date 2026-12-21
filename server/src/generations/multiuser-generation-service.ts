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
import { DurableGenerationStore } from './durable-store';
import { assertRecoveryArtifactInventory, classifyRecoveryInventory } from './recovery';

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
  private initialization: Promise<void> | null = null;

  constructor(options: MultiUserGenerationServiceOptions) {
    const { conversations, ...managerOptions } = options;
    this.conversations = conversations;
    this.managerOptions = managerOptions;
    this.coordinator = managerOptions.coordinator ?? new GenerationCapCoordinator();
    if (managerOptions.durable === true && this.coordinator.durableStore === undefined) {
      this.coordinator.durableStore = managerOptions.durableStore ?? new DurableGenerationStore({
        paths: conversations.paths,
        logger: managerOptions.logger,
        now: managerOptions.now,
        walMaxBytes: managerOptions.walMaxBytes,
        faultHooks: managerOptions.faultHooks,
      });
    }
  }

  initialize(): Promise<void> {
    this.initialization ??= (async () => {
      await this.conversations.initialize();
      const store = this.coordinator.durableStore;
      if (store === undefined) return;
      await store.initialize();
      const startupNow = this.managerOptions.now?.() ?? Date.now();
      const checkpointIds = await store.listCheckpointIds();
      const walIds = await store.listWalIds();
      assertRecoveryArtifactInventory(checkpointIds, walIds);
      const managers: PersistentGenerationManager[] = [];
      for (const userId of await this.conversations.listUserIds()) {
        managers.push(await this.managerFor(userId));
      }
      const entries: Array<{
        manager: PersistentGenerationManager;
        evidence: Awaited<ReturnType<PersistentGenerationManager['collectRecoveryEvidence']>>[number];
      }> = [];
      // Pass 1 completes for every owner before any pass-2 mutation.
      for (const manager of managers) {
        for (const evidence of await manager.collectRecoveryEvidence(startupNow)) {
          entries.push({ manager, evidence });
        }
      }
      const plans = classifyRecoveryInventory(
        entries.map((entry) => entry.evidence),
        {
          startupNow,
          retentionMs: this.managerOptions.retentionMs ?? 3_600_000,
        },
      );
      for (const [index, plan] of plans.entries()) {
        const entry = entries[index];
        if (entry !== undefined) await entry.manager.applyRecoveryPlan(plan, startupNow);
      }
    })();
    return this.initialization;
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

  async observeWithCursor(
    userId: string,
    generationId: string,
    observer: GenerationObserver,
    lastEventId?: number,
  ): Promise<GenerationObservation> {
    return (await this.managerFor(userId)).observeWithCursor(generationId, observer, lastEventId);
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
