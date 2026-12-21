import type {
  GenerationCreated,
  GenerationSseEvent,
  GenerationSnapshot,
  ModelInfo,
  PersistentGenerationCreated,
} from '@shared/generation';

import { AppError } from '../errors/app-error';
import type {
  GenerationManager,
  GenerationObserver,
  GenerationObservation,
  StartGenerationInput,
} from './generation-manager';
import type {
  PersistentGenerationInput,
  PersistentGenerationManager,
  StartPersistentOptions,
} from './persistent-generation-manager';

export interface GenerationObservationService {
  listModels(userId: string): Promise<ModelInfo[]>;
  getSnapshot(
    userId: string,
    generationId: string,
  ): GenerationSnapshot | Promise<GenerationSnapshot>;
  observe(
    userId: string,
    generationId: string,
    observer: GenerationObserver,
  ): GenerationObservation | Promise<GenerationObservation>;
  observeWithCursor?(
    userId: string,
    generationId: string,
    observer: GenerationObserver,
    lastEventId?: number,
  ): GenerationObservation | Promise<GenerationObservation>;
  terminalEvent(
    userId: string,
    generationId: string,
  ): GenerationSseEvent | Promise<GenerationSseEvent>;
  unobserve(userId: string, generationId: string, observer: GenerationObserver): void;
  cancel(userId: string, generationId: string): Promise<GenerationSnapshot>;
}

export interface LegacyGenerationRouteService extends GenerationObservationService {
  readonly kind: 'legacy';
  start(userId: string, input: StartGenerationInput): Promise<GenerationCreated>;
}

export interface PersistentGenerationRouteService extends GenerationObservationService {
  readonly kind: 'persistent';
  startConversation(
    userId: string,
    input: PersistentGenerationInput,
    options?: StartPersistentOptions,
  ): Promise<PersistentGenerationCreated>;
}

export type GenerationRouteService =
  LegacyGenerationRouteService | PersistentGenerationRouteService;

/** Explicit owner-checked adapter for retained Phase 2/3 direct tests. */
abstract class SingleUserGenerationBase implements GenerationObservationService {
  constructor(
    protected readonly manager: GenerationManager | PersistentGenerationManager,
    private readonly ownerId: string,
  ) {}

  protected assertOwner(userId: string): void {
    if (userId !== this.ownerId) throw AppError.generationNotFound();
  }

  async listModels(userId: string): Promise<ModelInfo[]> {
    this.assertOwner(userId);
    return this.manager.listModels();
  }

  getSnapshot(userId: string, generationId: string): GenerationSnapshot {
    this.assertOwner(userId);
    return this.manager.getSnapshot(generationId);
  }

  observe(
    userId: string,
    generationId: string,
    observer: GenerationObserver,
  ): GenerationObservation {
    this.assertOwner(userId);
    return this.manager.observe(generationId, observer);
  }

  terminalEvent(userId: string, generationId: string): GenerationSseEvent {
    this.assertOwner(userId);
    return this.manager.terminalEvent(generationId);
  }

  unobserve(userId: string, generationId: string, observer: GenerationObserver): void {
    this.assertOwner(userId);
    this.manager.unobserve(generationId, observer);
  }

  async cancel(userId: string, generationId: string): Promise<GenerationSnapshot> {
    this.assertOwner(userId);
    return this.manager.cancel(generationId);
  }
}

export class SingleUserLegacyGenerationService
  extends SingleUserGenerationBase
  implements LegacyGenerationRouteService
{
  readonly kind = 'legacy' as const;

  private readonly legacyManager: GenerationManager;

  constructor(manager: GenerationManager, ownerId: string) {
    super(manager, ownerId);
    this.legacyManager = manager;
  }

  async start(userId: string, input: StartGenerationInput): Promise<GenerationCreated> {
    this.assertOwner(userId);
    return this.legacyManager.start(input);
  }
}

export class SingleUserPersistentGenerationService
  extends SingleUserGenerationBase
  implements PersistentGenerationRouteService
{
  readonly kind = 'persistent' as const;

  private readonly persistentManager: PersistentGenerationManager;

  constructor(manager: PersistentGenerationManager, ownerId: string) {
    super(manager, ownerId);
    this.persistentManager = manager;
  }

  async startConversation(
    userId: string,
    input: PersistentGenerationInput,
    options: StartPersistentOptions = {},
  ): Promise<PersistentGenerationCreated> {
    this.assertOwner(userId);
    return this.persistentManager.startConversation(input, options);
  }

  async observeWithCursor(
    userId: string,
    generationId: string,
    observer: GenerationObserver,
    lastEventId?: number,
  ): Promise<GenerationObservation> {
    this.assertOwner(userId);
    return this.persistentManager.observeWithCursor(generationId, observer, lastEventId);
  }
}
