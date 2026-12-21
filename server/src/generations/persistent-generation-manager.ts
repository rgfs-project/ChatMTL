import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ErrorCode } from '@shared/errors';
import {
  createGenerationDelta,
  createGenerationSnapshot,
  createGenerationTerminalEvent,
  createPersistentGenerationCreated,
  GenerationState,
  NO_WRITE_DISPOSITIONS,
  isTerminalGenerationState,
  type GenerationCreated,
  type GenerationError,
  type GenerationSseEvent,
  type GenerationSnapshot,
  type GenerationTerminalEvent,
  type NoWriteCause,
  type PersistenceConflict,
  type ModelInfo,
  type PersistentGenerationCreated,
  type ProviderCapabilities,
  type ProviderCapabilitySources,
  type ProviderInfo,
  type ProviderModelGroup,
  type TerminalGenerationState,
} from '@shared/generation';
import {
  isCanonicalUuid,
  type AssistantBlock,
  type Conversation,
  type ToolBlock,
} from '@shared/conversation';
import { CanonicalBodyNormalizer, isUnicodeScalarString } from '@shared/conversation-format';

import { MAX_TIMER_MS } from '../config';
import { AppError } from '../errors/app-error';
import type { Logger } from '../logger';
import { fallbackTokenCount, type ExactBodyTokenCounter } from '../providers/counting';
import { normalizeProviderError, providerErrorToAppError } from '../providers/errors';
import type { ProviderRegistry, ValidatedProviderModel } from '../providers/registry';
import type { Provider, ProviderChatRequest } from '../providers/types';
import { AsyncQueue } from '../storage/lock';
import type { ConversationStorage } from '../storage/conversation-storage';
import {
  GenerationManager,
  type GenerationObserver,
  type GenerationObservation,
} from './generation-manager';
import { assembleInitialPromptWithPolicy, InitialContextTooLargeError } from './prompt';
import {
  canonicalOutcome,
  noWriteOutcome,
  validateCheckpointRecordClass,
  type CheckpointToolRecord,
  type GenerationCheckpoint,
  type OutcomeIntent,
  type RecoveryIntent,
} from './checkpoint';
import {
  DurableGenerationStore,
  DurableIOError,
  isUncertainDurabilityError,
  type DurableFaultHooks,
} from './durable-store';
import { WalValidationError } from './wal';
import {
  classifyRecovery,
  type ParentEvidence,
  type RecoveryPlan,
  type RecoveryRecordEvidence,
} from './recovery';

function validProviderId(value: string): boolean {
  return [...value].every((character) => {
    const code = character.charCodeAt(0);
    return code > 31 && code !== 127;
  });
}

export const persistentGenerationInputSchema = z.strictObject({
  conversationId: z.string().refine(isCanonicalUuid, 'Invalid conversation id'),
  // Optional only for Phase 3/4 compatibility; Phase 5 clients send the pair.
  providerId: z
    .string()
    .min(1)
    .max(128)
    .refine(
      (value) => value.trim() === value && value.trim().length > 0,
      'Provider must not be blank',
    )
    .refine(validProviderId, 'Provider must not contain control characters')
    .optional(),
  model: z
    .string()
    .min(1)
    .max(256)
    .refine((value) => value.trim().length > 0, 'Model must not be blank'),
  content: z
    .string()
    .min(1)
    .max(100_000)
    .refine(isUnicodeScalarString, 'Content must be Unicode-scalar text'),
});

export type PersistentGenerationInput = z.infer<typeof persistentGenerationInputSchema>;

export interface PersistentGenerationRecord {
  id: string;
  ownerId: string;
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
  providerId: string;
  model: string;
  /** Internal selected adapter; never serialized into a response DTO. */
  provider: Provider;
  timeoutMs: number;
  contextTokens: number;
  capabilities: ProviderCapabilities;
  capabilitySources: ProviderCapabilitySources;
  countRequestTokens: ExactBodyTokenCounter;
  request: ProviderChatRequest;
  serializedRequest: string;
  state: GenerationState;
  content: string;
  reasoning: string;
  createdAt: number;
  terminalAt?: number;
  lastEventId: number;
  observers: Set<GenerationObserver>;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  retentionTimer: ReturnType<typeof setTimeout> | null;
  contentNormalizer: CanonicalBodyNormalizer;
  reasoningNormalizer: CanonicalBodyNormalizer;
  tools: ToolBlock[];
  abortController: AbortController | null;
  dispatchRegistered: boolean;
  deletionMarked: boolean;
  barrierStarted: boolean;
  acceptingDeltas: boolean;
  terminalNotificationEnqueued: boolean;
  evicted?: boolean;
  terminalEvent: GenerationSseEvent | null;
  terminalPromise: Promise<GenerationSnapshot> | null;
  terminalError: { code: string } | null;
  /** Phase 6 production state; absent for the retained Phase 3 adapter. */
  durable?: DurableRecordState;
}

export interface DurableObserverQueue {
  events: GenerationSseEvent[];
  draining: boolean;
  waitingForTerminal?: boolean;
}

export interface DurableRecordState {
  checkpoint: GenerationCheckpoint;
  normalizedContent: string;
  normalizedReasoning: string;
  appendChain: Promise<void>;
  appendError: unknown | null;
  ring: GenerationSseEvent[];
  observerQueues: Map<GenerationObserver, DurableObserverQueue>;
  recovered: boolean;
  checkpointTimer: ReturnType<typeof setInterval> | null;
  terminalDto: GenerationTerminalEvent | null;
}

interface Reservation {
  token: string;
  conversationId: string;
  /** Includes DATA_DIR and local user, not just the conversation UUID. */
  conversationKey: string;
  owner: PersistentGenerationManager;
}

/** Shared cap state can be injected for deterministic multi-manager tests. */
export class GenerationCapCoordinator {
  readonly queue = new AsyncQueue();
  readonly records = new Set<PersistentGenerationRecord>();
  readonly reservations = new Map<string, Reservation>();
  readonly owners = new Set<PersistentGenerationManager>();
  /** Shared by all owner engines in the single production process. */
  durableStore?: DurableGenerationStore;

  get count(): number {
    return this.records.size + this.reservations.size;
  }
}

export interface PersistentGenerationManagerOptions {
  /** Legacy single-provider adapter retained for Phase 2/3 direct users. */
  provider?: Provider | null;
  /** Shared Phase 5 pair-aware production registry. */
  providerRegistry?: ProviderRegistry;
  storage: ConversationStorage;
  timeoutMs?: number;
  maxOutputTokens?: number;
  defaultContextTokens?: number;
  retentionMs?: number;
  cap?: number;
  now?: () => number;
  idFactory?: () => string;
  logger?: Logger;
  coordinator?: GenerationCapCoordinator;
  housekeepingEnabled?: boolean;
  housekeepingIntervalMs?: number;
  providerId?: string;
  /** Enable the Phase 6 durable production lifecycle (legacy default: false). */
  durable?: boolean;
  durableStore?: DurableGenerationStore;
  walMaxBytes?: number;
  checkpointMs?: number;
  replayEvents?: number;
  faultHooks?: DurableFaultHooks;
  onUncertain?: (error: unknown) => void;
}

export interface StartPersistentOptions {
  /** Called after acceptance/lock release and before the provider microtask. */
  afterAccept?: (created: PersistentGenerationCreated) => void | Promise<void>;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  timer.unref?.();
}

function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

function persistenceError(
  error: unknown,
  persistence: 'none' | 'user-appended',
  userMessageId?: string,
): AppError {
  if (isAppError(error)) {
    return new AppError(error.status, error.code, error.message, {
      ...error.details,
      persistence,
      ...(persistence === 'user-appended' && userMessageId !== undefined ? { userMessageId } : {}),
    });
  }
  return new AppError(500, ErrorCode.INTERNAL, 'Internal server error', {
    persistence,
    ...(persistence === 'user-appended' && userMessageId !== undefined ? { userMessageId } : {}),
  });
}

function validTerminalAt(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('terminalAt must be a non-negative safe-integer Unix epoch milliseconds');
  }
}

function terminalStatus(state: TerminalGenerationState): AssistantBlock['status'] {
  return state === GenerationState.COMPLETED ? 'complete' : state;
}

function toolCheckpoint(tool: ToolBlock, status = tool.status): CheckpointToolRecord {
  return {
    id: tool.id,
    assistantId: tool.assistantId,
    callId: tool.callId,
    name: tool.name,
    arguments: tool.arguments,
    status,
    body: tool.body,
  };
}

function toolBlock(tool: CheckpointToolRecord): ToolBlock {
  return {
    type: 'tool',
    id: tool.id,
    assistantId: tool.assistantId,
    callId: tool.callId,
    name: tool.name,
    arguments: tool.arguments,
    status: tool.status === 'active' ? 'interrupted' : tool.status,
    body: tool.body,
  };
}

function safeErrorCode(error: unknown): string {
  if (isAppError(error)) return error.code;
  return normalizeProviderError(error).code;
}

/**
 * Phase 3 process-local acceptance, canonical terminal writes, and observation.
 * No durable checkpoint/WAL/recovery state is created in this class.
 */
export class PersistentGenerationManager {
  readonly maxOutputTokens: number;
  readonly defaultContextTokens: number;
  readonly storage: ConversationStorage;
  readonly coordinator: GenerationCapCoordinator;
  private readonly provider: Provider | null;
  private readonly providerRegistry: ProviderRegistry | undefined;
  private readonly discovery: GenerationManager;
  private readonly timeoutMs: number;
  private readonly retentionMs: number;
  private readonly cap: number;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly logger: Logger | undefined;
  private readonly housekeepingEnabled: boolean;
  private readonly providerId: string;
  readonly durable: boolean;
  readonly durableStore: DurableGenerationStore | null;
  private readonly checkpointMs: number;
  private readonly replayEvents: number;
  private readonly onUncertain: ((error: unknown) => void) | undefined;
  private readonly records = new Map<string, PersistentGenerationRecord>();
  private readonly usedIds = new Set<string>();
  /** Process-local diagnostic only; never exposed by a route. */
  readonly evictedIds: string[] = [];
  private readonly housekeepingTimer: ReturnType<typeof setInterval> | null = null;
  private durableInitialization: Promise<void> | null = null;
  private closed = false;

  constructor(options: PersistentGenerationManagerOptions) {
    this.provider = options.provider ?? null;
    this.providerRegistry = options.providerRegistry;
    this.storage = options.storage;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.maxOutputTokens = options.maxOutputTokens ?? 2_048;
    this.defaultContextTokens = options.defaultContextTokens ?? 4_096;
    this.retentionMs = options.retentionMs ?? 3_600_000;
    this.cap = options.cap ?? 100;
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    this.logger = options.logger;
    this.coordinator = options.coordinator ?? new GenerationCapCoordinator();
    this.housekeepingEnabled = options.housekeepingEnabled ?? true;
    this.providerId = options.providerId ?? 'local';
    this.durable = options.durable ?? false;
    this.checkpointMs = options.checkpointMs ?? 1000;
    this.replayEvents = options.replayEvents ?? 2000;
    this.onUncertain = options.onUncertain;
    this.durableStore = this.durable
      ? (options.durableStore ??
        this.coordinator.durableStore ??
        new DurableGenerationStore({
          paths: this.storage.paths,
          logger: this.logger,
          now: this.now,
          walMaxBytes: options.walMaxBytes,
          faultHooks: options.faultHooks,
        }))
      : null;
    if (this.durableStore !== null) this.coordinator.durableStore = this.durableStore;
    if (
      !Number.isInteger(this.timeoutMs) ||
      this.timeoutMs <= 0 ||
      this.timeoutMs > MAX_TIMER_MS ||
      !Number.isInteger(this.maxOutputTokens) ||
      this.maxOutputTokens <= 0 ||
      !Number.isInteger(this.defaultContextTokens) ||
      this.defaultContextTokens <= 0 ||
      !Number.isInteger(this.retentionMs) ||
      this.retentionMs < 0 ||
      this.retentionMs > MAX_TIMER_MS ||
      !Number.isInteger(this.cap) ||
      this.cap <= 0 ||
      !Number.isInteger(this.checkpointMs) ||
      this.checkpointMs <= 0 ||
      this.checkpointMs > MAX_TIMER_MS ||
      !Number.isSafeInteger(this.replayEvents) ||
      this.replayEvents <= 0
    ) {
      throw new TypeError('Invalid generation limits');
    }
    // Reuse the Phase 2 discovery validator without using its legacy cap or
    // generation records.  Discovery remains fresh on every call.
    this.discovery = new GenerationManager({
      provider: this.provider,
      timeoutMs: this.timeoutMs,
      maxOutputTokens: this.maxOutputTokens,
      defaultContextTokens: this.defaultContextTokens,
      retentionMs: this.retentionMs,
      cap: this.cap,
      now: this.now,
      logger: this.logger,
    });
    this.coordinator.owners.add(this);
    this.storage.setDeletionMarkHandler((conversationId) => {
      this.handleDeletionMark(conversationId);
    });
    const interval = options.housekeepingIntervalMs ?? 1_000;
    if (!Number.isInteger(interval) || interval <= 0 || interval > MAX_TIMER_MS) {
      throw new TypeError('Invalid housekeeping interval');
    }
    if (this.housekeepingEnabled) {
      this.housekeepingTimer = setInterval(() => {
        void this.runHousekeeping().catch((error: unknown) => {
          this.logger?.error('generation housekeeping failed', { err: error });
        });
      }, interval);
      unrefTimer(this.housekeepingTimer);
    }
  }

  get size(): number {
    return this.records.size;
  }

  get reservationCount(): number {
    return this.coordinator.reservations.size;
  }

  get capacityCount(): number {
    return this.coordinator.count;
  }

  initialize(): Promise<void> {
    if (this.durableStore === null) return Promise.resolve();
    this.durableInitialization ??= this.durableStore.initialize();
    return this.durableInitialization;
  }

  async listModels(): Promise<ModelInfo[]> {
    if (this.providerRegistry !== undefined) {
      return (await this.listProviderModels()).flatMap((group) => group.models);
    }
    return this.discovery.listModels();
  }

  async listProviderModels(): Promise<ProviderModelGroup[]> {
    if (this.providerRegistry === undefined) throw AppError.providerUnavailable();
    return this.providerRegistry.listProviderModels();
  }

  async listProviders(): Promise<ProviderInfo[]> {
    if (this.providerRegistry === undefined) throw AppError.providerUnavailable();
    return this.providerRegistry.listProviders();
  }

  private mintId(): string {
    const id = this.idFactory();
    if (!isCanonicalUuid(id) || this.usedIds.has(id) || this.records.has(id)) {
      throw new TypeError('Could not mint a unique canonical generation id');
    }
    this.usedIds.add(id);
    return id;
  }

  private require(id: string): PersistentGenerationRecord {
    const record = this.records.get(id);
    if (record === undefined || record.evicted === true) throw AppError.generationNotFound();
    return record;
  }

  /** Test/inspection surface is never mounted as an HTTP DTO. */
  getRecord(id: string): Readonly<PersistentGenerationRecord> {
    return this.require(id);
  }

  private async validateModel(
    model: string,
    persistence: 'none' | 'dispatch',
    providerId = this.providerId,
  ): Promise<ValidatedProviderModel> {
    if (this.providerRegistry !== undefined) {
      try {
        return await this.providerRegistry.validatePair(providerId, model);
      } catch (error) {
        const safe = error instanceof AppError ? error : providerErrorToAppError(error);
        if (persistence === 'dispatch') throw safe;
        throw persistenceError(safe, 'none');
      }
    }
    if (providerId !== this.providerId) {
      const error = AppError.providerNotFound();
      if (persistence === 'dispatch') throw error;
      throw persistenceError(error, 'none');
    }
    try {
      let models = await this.discovery.listModels();
      if (!models.some((candidate) => candidate.id === model)) {
        // Exactly one fresh retry on a miss; no cache or unverified pair source.
        models = await this.discovery.listModels();
      }
      const selected = models.find((candidate) => candidate.id === model);
      if (selected === undefined) throw AppError.modelNotFound();
      if (this.provider === null) throw AppError.providerUnavailable();
      return {
        providerId: this.providerId,
        modelId: model,
        provider: this.provider,
        model: selected,
        timeoutMs: this.timeoutMs,
        contextTokens: this.defaultContextTokens,
        capabilities: { vision: false, reasoning: false, tools: false, requestTokenCount: false },
        capabilitySources: {
          vision: 'default',
          reasoning: 'default',
          tools: 'default',
          requestTokenCount: 'fallback',
          contextTokens: 'default',
        },
        countRequestTokens: async (body) => fallbackTokenCount(body),
        exactBodyCounterEnabled: false,
      };
    } catch (error) {
      if (persistence === 'dispatch') throw error;
      throw persistenceError(error, 'none');
    }
  }

  private conversationKey(conversationId: string): string {
    return `${this.storage.paths.dataDir}\0${this.storage.paths.lockKey(conversationId)}`;
  }

  private coordinatedRecords(): Array<{
    owner: PersistentGenerationManager;
    record: PersistentGenerationRecord;
  }> {
    return [...this.coordinator.owners].flatMap((owner) =>
      [...owner.records.values()].map((record) => ({ owner, record })),
    );
  }

  private assertNoActive(conversationId: string): void {
    const key = this.conversationKey(conversationId);
    for (const { owner, record } of this.coordinatedRecords()) {
      if (
        owner.conversationKey(record.conversationId) === key &&
        !isTerminalGenerationState(record.state)
      ) {
        throw AppError.generationInProgress({ persistence: 'none' });
      }
    }
    for (const reservation of this.coordinator.reservations.values()) {
      if (reservation.conversationKey === key) {
        throw AppError.generationInProgress({ persistence: 'none' });
      }
    }
  }

  private async recoveryParentEvidence(
    checkpoint: GenerationCheckpoint,
  ): Promise<ParentEvidence> {
    return this.storage.withConversationLock(checkpoint.conversationId, async () => {
      let result;
      try {
        result = await this.storage.readResultLocked(checkpoint.conversationId);
      } catch (error) {
        if (isAppError(error) && error.code === ErrorCode.NOT_FOUND) {
          return { status: 'deleted', group: { status: 'absent' } };
        }
        if (isAppError(error) && error.code === ErrorCode.CONVERSATION_MALFORMED) {
          return { status: 'malformed', group: { status: 'absent' } };
        }
        return { status: 'io', group: { status: 'absent' } };
      }
      if (result.status === 'malformed') {
        return { status: 'malformed', group: { status: 'absent' } };
      }
      const messages = result.conversation.messages;
      const assistantIndex = messages.findIndex(
        (message) => message.type === 'assistant' && message.id === checkpoint.assistantMessageId,
      );
      const related = (message: Conversation['messages'][number]): boolean =>
        (message.type === 'assistant' && message.id === checkpoint.assistantMessageId) ||
        (message.type === 'reasoning' && message.id === checkpoint.assistantMessageId) ||
        (message.type === 'tool' && message.assistantId === checkpoint.assistantMessageId);
      if (assistantIndex < 0) {
        return {
          status: 'valid',
          conversation: result.conversation,
          group: { status: messages.some(related) ? 'partial' : 'absent' },
        };
      }
      let start = assistantIndex;
      const beforeReasoning = messages[start - 1];
      if (beforeReasoning?.type === 'reasoning' && beforeReasoning.id === checkpoint.assistantMessageId) {
        start -= 1;
      }
      while (start > 0) {
        const previous = messages[start - 1];
        if (previous?.type === 'tool' && previous.assistantId === checkpoint.assistantMessageId) {
          start -= 1;
        } else break;
      }
      const group = messages.slice(start, assistantIndex + 1);
      const tools = group.filter((message) => message.type === 'tool');
      const reasoning = group.find((message) => message.type === 'reasoning');
      const assistant = group[group.length - 1];
      let cursor = 0;
      let ordered = true;
      for (const tool of tools) {
        if (group[cursor] !== tool) ordered = false;
        cursor += 1;
      }
      if (reasoning !== undefined) {
        if (group[cursor] !== reasoning) ordered = false;
        cursor += 1;
      }
      if (group[cursor] !== assistant || cursor !== group.length - 1) ordered = false;
      const allRelatedInside = messages.every(
        (message, index) => !related(message) || (index >= start && index <= assistantIndex),
      );
      return {
        status: 'valid',
        conversation: result.conversation,
        group: {
          status: ordered && allRelatedInside ? 'complete' : 'mismatch',
          assistant: assistant?.type === 'assistant' ? assistant : undefined,
          reasoning: reasoning?.type === 'reasoning' ? reasoning : undefined,
          tools: tools.filter((message) => message.type === 'tool'),
        },
      };
    });
  }

  /** Read-only pass-1 evidence collection for this owner; no artifacts mutate. */
  async collectRecoveryEvidence(startupNow = this.now()): Promise<RecoveryRecordEvidence[]> {
    await this.initialize();
    const store = this.durableStore;
    if (store === null) return [];
    const evidence: RecoveryRecordEvidence[] = [];
    for (const generationId of await store.listCheckpointIds()) {
      const checkpoint = await store.readCheckpoint(generationId);
      if (checkpoint.ownerId !== this.storage.localUserId) continue;
      const parent = await this.recoveryParentEvidence(checkpoint);
      const terminal = isTerminalGenerationState(checkpoint.state);
      const sweepPossible =
        checkpoint.evictedAt !== undefined ||
        parent.status === 'missing' ||
        parent.status === 'deleted' ||
        (terminal &&
          checkpoint.terminalAt !== undefined &&
          BigInt(startupNow) >= BigInt(checkpoint.terminalAt) + BigInt(this.retentionMs));
      let wal;
      try {
        wal = await store.readWal(generationId, false);
        if (!sweepPossible) {
          if (
            wal.bytes.length === 0 &&
            (checkpoint.walBytes > 0 ||
              checkpoint.walContentSnapshot.length > 0 ||
              checkpoint.walReasoningSnapshot.length > 0)
          ) {
            throw new WalValidationError('Required WAL is missing');
          }
          store.validateCheckpointWalEvidence(checkpoint, wal);
        }
      } catch (error) {
        if (!sweepPossible) throw error;
        wal = { records: [], completeBytes: 0, incompleteTail: '', bytes: Buffer.alloc(0) };
      }
      evidence.push({ checkpoint, wal, parent, walCorrupt: sweepPossible });
    }
    return evidence;
  }

  private hydrateRecoveredRecord(
    checkpoint: GenerationCheckpoint,
    content: string,
    reasoning: string,
    lastEventId: number,
  ): PersistentGenerationRecord {
    const saved = checkpoint.request as Partial<ProviderChatRequest>;
    if (!Array.isArray(saved.messages)) throw new TypeError('Accepted request evidence is invalid');
    const request: ProviderChatRequest = {
      requestId: checkpoint.generationId,
      model: checkpoint.model,
      messages: saved.messages.map((message) => ({ ...message })),
      maxOutputTokens: saved.maxOutputTokens ?? this.maxOutputTokens,
    };
    const provider: Provider = {
      listModels: () => Promise.reject(AppError.providerUnavailable()),
      streamChat: () => Promise.reject(AppError.providerUnavailable()),
      cancel: () => Promise.resolve(),
    };
    const intent = checkpoint.outcome ?? checkpoint.recoveryIntent;
    const mapping = checkpoint.noWriteCause === undefined
      ? null
      : NO_WRITE_DISPOSITIONS[checkpoint.noWriteCause];
    return {
      id: checkpoint.generationId,
      ownerId: checkpoint.ownerId,
      conversationId: checkpoint.conversationId,
      userMessageId: checkpoint.userMessageId,
      assistantMessageId: checkpoint.assistantMessageId,
      providerId: checkpoint.providerId,
      model: checkpoint.model,
      provider,
      timeoutMs: this.timeoutMs,
      contextTokens: this.defaultContextTokens,
      capabilities: { vision: false, reasoning: false, tools: false, requestTokenCount: false },
      capabilitySources: {
        vision: 'default',
        reasoning: 'default',
        tools: 'default',
        requestTokenCount: 'fallback',
        contextTokens: 'default',
      },
      countRequestTokens: async (body) => fallbackTokenCount(body),
      request,
      serializedRequest: checkpoint.serializedRequest,
      state: checkpoint.state,
      content,
      reasoning,
      createdAt: checkpoint.terminalAt ?? this.now(),
      terminalAt: checkpoint.terminalAt,
      lastEventId,
      observers: new Set(),
      timeoutTimer: null,
      retentionTimer: null,
      contentNormalizer: new CanonicalBodyNormalizer(),
      reasoningNormalizer: new CanonicalBodyNormalizer(),
      tools: checkpoint.tools.map(toolBlock),
      abortController: null,
      dispatchRegistered: false,
      deletionMarked: false,
      barrierStarted: false,
      acceptingDeltas: false,
      terminalNotificationEnqueued: isTerminalGenerationState(checkpoint.state),
      terminalEvent: null,
      terminalPromise: null,
      terminalError: isTerminalGenerationState(checkpoint.state)
        ? mapping
          ? { code: mapping.code }
          : intent?.rootError ?? null
        : null,
      durable: {
        checkpoint,
        normalizedContent: content,
        normalizedReasoning: reasoning,
        appendChain: Promise.resolve(),
        appendError: null,
        ring: [],
        observerQueues: new Map(),
        recovered: true,
        checkpointTimer: null,
        terminalDto: null,
      },
    };
  }

  private finishRecoveredRecord(record: PersistentGenerationRecord): void {
    const durable = record.durable;
    const checkpoint = durable?.checkpoint;
    if (durable === undefined || checkpoint === undefined) {
      throw new TypeError('Recovered durable record required');
    }
    record.state = checkpoint.state;
    record.terminalAt = checkpoint.terminalAt;
    record.content = checkpoint.contentOrigin === 'unpersisted' ? '' : (checkpoint.content ?? record.content);
    record.reasoning = checkpoint.contentOrigin === 'unpersisted' ? '' : (checkpoint.reasoning ?? record.reasoning);
    record.tools = checkpoint.tools.map(toolBlock);
    if (isTerminalGenerationState(checkpoint.state)) {
      const terminalId = checkpoint.terminalEventId;
      if (terminalId === undefined || checkpoint.terminalAt === undefined) {
        throw new TypeError('Recovered terminal metadata is incomplete');
      }
      const mapping = checkpoint.noWriteCause === undefined
        ? null
        : NO_WRITE_DISPOSITIONS[checkpoint.noWriteCause];
      const intent = checkpoint.outcome ?? checkpoint.recoveryIntent;
      const error = mapping ? { code: mapping.code } : intent?.rootError ?? null;
      const dto = createGenerationTerminalEvent({
        generationId: record.id,
        assistantMessageId: record.assistantMessageId,
        model: record.model,
        state: checkpoint.state,
        coveredEventId: terminalId,
        canonicalPersisted: checkpoint.canonicalPersisted,
        contentOrigin: checkpoint.contentOrigin === 'canonical' ? 'canonical' : 'unpersisted',
        persistenceConflict: checkpoint.persistenceConflict,
        error,
      });
      durable.terminalDto = dto;
      record.terminalEvent = { id: terminalId, event: 'terminal', data: dto };
      record.terminalError = error;
      record.terminalNotificationEnqueued = true;
    }
    this.records.set(record.id, record);
    this.coordinator.records.add(record);
    this.usedIds.add(record.id);
    this.usedIds.add(record.userMessageId);
    this.usedIds.add(record.assistantMessageId);
  }

  /** Apply one already classified plan; returns false for another owner's id. */
  async applyRecoveryPlan(plan: RecoveryPlan, startupNow: number): Promise<boolean> {
    const store = this.durableStore;
    if (store === null) return false;
    const current = await store.readCheckpoint(plan.generationId);
    if (current.ownerId !== this.storage.localUserId) return false;
    if (plan.class === 1) {
      await store.cleanupArtifacts(plan.generationId);
      return true;
    }
    const wal = await store.readWal(plan.generationId, false);
    const walHighWater = wal.records.reduce((maximum, record) => Math.max(maximum, record.eventId), 0);
    const lastEventId = current.terminalEventId === undefined
      ? Math.max(current.eventIdHighWater, walHighWater)
      : walHighWater;
    const record = this.hydrateRecoveredRecord(
      current,
      plan.content,
      plan.reasoning,
      lastEventId,
    );
    await this.storage.withConversationLock(current.conversationId, async () => {
      await store.withGenerationLock(plan.generationId, async () => {
        if (plan.class === 5) await store.truncateWalTailLocked(plan.generationId);
        const terminalMetadata = (checkpoint: GenerationCheckpoint) => {
          const highWater = Math.max(plan.highWater, checkpoint.eventIdHighWater, record.lastEventId);
          const terminalId = checkpoint.terminalEventId ?? highWater + 1;
          const terminalAt = checkpoint.terminalAt ?? startupNow;
          validTerminalAt(terminalAt);
          return { terminalId, terminalAt, highWater: Math.max(highWater, terminalId) };
        };
        if (plan.class === 5) {
          const recoveryIntent = plan.outcome as RecoveryIntent;
          if (record.durable?.checkpoint.recoveryIntent === undefined) {
            await this.persistDurableCheckpoint(
              record,
              true,
              (checkpoint) => {
                const next: GenerationCheckpoint = {
                  ...checkpoint,
                  state: GenerationState.COMMIT_PENDING,
                  pendingCommit: undefined,
                  outcome: undefined,
                  recoveryIntent,
                  tools: recoveryIntent.tools,
                  canonicalPersisted: false,
                  contentOrigin: 'live',
                  persistenceConflict: null,
                  noWriteCause: undefined,
                  content: record.content,
                  reasoning: record.reasoning,
                };
                validateCheckpointRecordClass(next, 'recovery');
                return next;
              },
              true,
            );
          }
          record.state = GenerationState.COMMIT_PENDING;
          const appended = await this.storage.appendTerminalLocked(current.conversationId, {
            assistant: {
              type: 'assistant',
              id: current.assistantMessageId,
              body: plan.content,
              status: 'interrupted',
              provider: current.providerId,
              model: current.model,
            },
            reasoning: plan.reasoning.length > 0
              ? { type: 'reasoning', id: current.assistantMessageId, body: plan.reasoning }
              : undefined,
            tools: plan.tools.map(toolBlock),
            autoTitle: false,
          });
          record.content = appended.conversation.messages.find(
            (message) => message.type === 'assistant' && message.id === current.assistantMessageId,
          )?.body ?? plan.content;
          record.reasoning = appended.conversation.messages.find(
            (message) => message.type === 'reasoning' && message.id === current.assistantMessageId,
          )?.body ?? plan.reasoning;
          const frozenIntent = record.durable?.checkpoint.recoveryIntent ?? recoveryIntent;
          await this.persistDurableCheckpoint(
            record,
            true,
            (checkpoint) => {
              const metadata = terminalMetadata(checkpoint);
              const next: GenerationCheckpoint = {
                ...checkpoint,
                state: GenerationState.INTERRUPTED,
                pendingCommit: undefined,
                outcome: undefined,
                recoveryIntent: frozenIntent,
                tools: plan.tools,
                canonicalPersisted: true,
                contentOrigin: 'canonical',
                persistenceConflict: null,
                noWriteCause: undefined,
                terminalEventId: metadata.terminalId,
                terminalAt: metadata.terminalAt,
                eventIdHighWater: metadata.highWater,
                content: record.content,
                reasoning: record.reasoning,
              };
              validateCheckpointRecordClass(next, 'recovered-terminal');
              return next;
            },
            true,
          );
        } else if (plan.class === 4) {
          await this.persistDurableCheckpoint(
            record,
            true,
            (checkpoint) => {
              const metadata = terminalMetadata(checkpoint);
              const tools = checkpoint.tools.map((tool, index) =>
                tool.status === 'active' ? (plan.tools[index] ?? tool) : tool,
              );
              const next: GenerationCheckpoint = {
                ...checkpoint,
                state: plan.terminalState,
                pendingCommit: undefined,
                tools,
                canonicalPersisted: true,
                contentOrigin: 'canonical',
                persistenceConflict: null,
                noWriteCause: undefined,
                terminalEventId: metadata.terminalId,
                terminalAt: metadata.terminalAt,
                eventIdHighWater: metadata.highWater,
                content: plan.content,
                reasoning: plan.reasoning,
              };
              validateCheckpointRecordClass(next, 'recovered-terminal');
              return next;
            },
            true,
          );
        } else {
          const cause = plan.noWriteCause;
          if (cause === undefined) throw new TypeError('No-write recovery cause required');
          const mapping = NO_WRITE_DISPOSITIONS[cause];
          await this.persistDurableCheckpoint(
            record,
            true,
            (checkpoint) => {
              const metadata = terminalMetadata(checkpoint);
              const next: GenerationCheckpoint = {
                ...checkpoint,
                state: mapping.state,
                pendingCommit: undefined,
                outcome: plan.createOutcome === false ? checkpoint.outcome : plan.outcome as OutcomeIntent,
                recoveryIntent: checkpoint.recoveryIntent,
                canonicalPersisted: false,
                contentOrigin: 'unpersisted',
                persistenceConflict: { kind: cause, safeCode: mapping.code },
                noWriteCause: cause,
                terminalEventId: metadata.terminalId,
                terminalAt: metadata.terminalAt,
                eventIdHighWater: metadata.highWater,
                content: '',
                reasoning: '',
              };
              validateCheckpointRecordClass(next, 'recovered-terminal');
              return next;
            },
            true,
          );
        }
      });
    });
    this.finishRecoveredRecord(record);
    return true;
  }

  private failDurable(error: unknown): never {
    if (isUncertainDurabilityError(error)) {
      this.closed = true;
      this.onUncertain?.(error);
    }
    throw error;
  }

  private async persistDurableCheckpoint(
    record: PersistentGenerationRecord,
    mandatory: boolean,
    update: (current: GenerationCheckpoint) => GenerationCheckpoint,
    alreadyLocked = false,
  ): Promise<GenerationCheckpoint> {
    const durable = record.durable;
    const store = this.durableStore;
    if (durable === undefined || store === null) throw new TypeError('Durable record required');
    try {
      const write = (current: GenerationCheckpoint) => {
        const merged = { ...current, ...durable.checkpoint, epoch: current.epoch };
        return { ...update(merged), epoch: current.epoch };
      };
      const next = alreadyLocked
        ? await store.writeCheckpointLocked(record.id, write)
        : await store.writeCheckpoint(record.id, write);
      durable.checkpoint = next;
      return next;
    } catch (error) {
      if (!mandatory && error instanceof DurableIOError && !error.uncertain) {
        this.logger?.warn('checkpointDegraded', { generationId: record.id, operation: error.operation });
        return durable.checkpoint;
      }
      return this.failDurable(error);
    }
  }

  private updateDurableEvidence(
    record: PersistentGenerationRecord,
    walBytes: number,
    epoch: number,
  ): void {
    const durable = record.durable;
    if (durable === undefined) return;
    durable.checkpoint = {
      ...durable.checkpoint,
      epoch: Math.max(durable.checkpoint.epoch, epoch),
      eventIdHighWater: Math.max(durable.checkpoint.eventIdHighWater, record.lastEventId),
      walContentSnapshot: record.content,
      walReasoningSnapshot: record.reasoning,
      walContentUtf8Bytes: Buffer.byteLength(record.content),
      walReasoningUtf8Bytes: Buffer.byteLength(record.reasoning),
      walBytes,
    };
  }

  private drainDurableQueue(
    record: PersistentGenerationRecord,
    observer: GenerationObserver,
    queue: DurableObserverQueue,
  ): void {
    if (queue.draining) return;
    queue.draining = true;
    void (async () => {
      try {
        while (queue.events.length > 0) {
          const event = queue.events.shift();
          if (event === undefined) break;
          observer.send(event);
        }
      } catch (error) {
        this.logger?.warn('generation observer write failed', { generationId: record.id, err: error });
        record.observers.delete(observer);
        record.durable?.observerQueues.delete(observer);
      } finally {
        queue.draining = false;
        if (queue.events.length > 0) this.drainDurableQueue(record, observer, queue);
      }
    })();
  }

  /** Call with the generation lock held; socket draining happens after release. */
  private queueDurableEvent(
    record: PersistentGenerationRecord,
    event: GenerationSseEvent,
  ): Array<[GenerationObserver, DurableObserverQueue]> {
    const durable = record.durable;
    if (durable === undefined) return [];
    if (event.event !== 'terminal') {
      durable.ring.push(event);
      if (durable.ring.length > this.replayEvents) {
        durable.ring.splice(0, durable.ring.length - this.replayEvents);
      }
    }
    const queues: Array<[GenerationObserver, DurableObserverQueue]> = [];
    for (const [observer, queue] of durable.observerQueues) {
      if (queue.waitingForTerminal && event.event !== 'terminal') continue;
      if (queue.waitingForTerminal && event.event === 'terminal') {
        const snapshot = this.snapshot(record);
        queue.events.push({
          id: snapshot.coveredEventId ?? record.lastEventId,
          event: 'resync',
          data: snapshot,
        });
        queue.waitingForTerminal = false;
      }
      queue.events.push(event);
      queues.push([observer, queue]);
    }
    return queues;
  }

  private enqueueDurableDelta(
    record: PersistentGenerationRecord,
    kind: 'content' | 'reasoning',
    delta: string,
  ): void {
    const durable = record.durable;
    const store = this.durableStore;
    if (durable === undefined || store === null || delta.length === 0) return;
    const operation = async () => {
      if (durable.appendError !== null || record.evicted === true) return;
      let queues: Array<[GenerationObserver, DurableObserverQueue]> = [];
      await store.withGenerationLock(record.id, async () => {
        const appended = await store.appendWalLocked(record.id, {
          kind,
          payload: delta,
          eventId: record.lastEventId + 1,
        });
        record.lastEventId = appended.record.eventId;
        if (kind === 'content') record.content += delta;
        else record.reasoning += delta;
        this.updateDurableEvidence(record, appended.completeBytes, appended.record.epoch);
        const event: GenerationSseEvent = {
          id: appended.record.eventId,
          event: kind,
          data: createGenerationDelta(delta),
        };
        queues = this.queueDurableEvent(record, event);
      });
      for (const [observer, queue] of queues) this.drainDurableQueue(record, observer, queue);
    };
    durable.appendChain = durable.appendChain.then(operation).catch((error: unknown) => {
      durable.appendError = error;
      if (isUncertainDurabilityError(error)) {
        this.closed = true;
        this.onUncertain?.(error);
        return;
      }
      record.terminalError = {
        code: error instanceof DurableIOError && error.operation === 'WAL bound'
          ? ErrorCode.PAYLOAD_TOO_LARGE
          : ErrorCode.INTERNAL,
      };
      record.abortController?.abort();
      queueMicrotask(() => {
        void this.finalize(record, GenerationState.FAILED).catch((finalizeError: unknown) => {
          this.logger?.error('generation WAL failure disposition failed', { err: finalizeError });
        });
      });
    });
  }

  private replaySuffix(
    record: PersistentGenerationRecord,
    cursor: number,
  ): GenerationSseEvent[] | null {
    const durable = record.durable;
    if (durable === undefined || !Number.isSafeInteger(cursor) || cursor < 0) return null;
    const highWater = Math.max(record.lastEventId, durable.checkpoint.terminalEventId ?? 0);
    if (cursor > highWater) return null;
    if (cursor === highWater) return durable.ring.length > 0 ? [] : null;
    const events = durable.ring.filter((event) => event.id > cursor && event.event !== 'terminal');
    if (events.length === 0) return null;
    let expected = cursor + 1;
    const skips = durable.checkpoint.eventSkipRanges;
    const advanceSkips = () => {
      let changed = true;
      while (changed) {
        changed = false;
        for (const range of skips) {
          if (expected >= range.start && expected <= range.end) {
            expected = range.end + 1;
            changed = true;
          }
        }
      }
    };
    advanceSkips();
    for (const event of events) {
      if (event.id !== expected) return null;
      expected += 1;
      advanceSkips();
    }
    if (expected <= record.lastEventId) return null;
    return events;
  }

  /** Atomic snapshot/replay capture and observer registration for Phase 6 routes. */
  async observeWithCursor(
    id: string,
    observer: GenerationObserver,
    lastEventId?: number,
  ): Promise<GenerationObservation> {
    await this.initialize();
    const record = this.require(id);
    const durable = record.durable;
    const store = this.durableStore;
    if (durable === undefined || store === null) {
      return this.observe(id, observer);
    }
    return store.withGenerationLock(id, async () => {
      const snapshot = this.snapshot(record);
      const covered = snapshot.coveredEventId ?? record.lastEventId;
      const control = (event: 'snapshot' | 'resync'): GenerationSseEvent => ({
        id: covered,
        event,
        data: snapshot,
      });
      const terminal = isTerminalGenerationState(record.state);
      if (record.barrierStarted || record.state === GenerationState.COMMIT_PENDING) {
        const queue: DurableObserverQueue = { events: [], draining: false, waitingForTerminal: true };
        durable.observerQueues.set(observer, queue);
        record.observers.add(observer);
        return { snapshotEvent: control('snapshot'), terminal: false, events: [] };
      }
      let initial: GenerationSseEvent[];
      if (lastEventId === undefined) {
        initial = [control('snapshot')];
      } else {
        const suffix = durable.recovered ? null : this.replaySuffix(record, lastEventId);
        initial = suffix === null ? [control('resync')] : suffix;
        if (suffix === null && initial.length === 0) initial = [control('resync')];
      }
      if (terminal) {
        if (record.terminalEvent === null) throw AppError.internal('Terminal event metadata is not durable');
        initial = [...initial, record.terminalEvent];
      } else {
        const queue: DurableObserverQueue = { events: [], draining: false };
        durable.observerQueues.set(observer, queue);
        record.observers.add(observer);
      }
      return {
        snapshotEvent: initial[0] ?? control('snapshot'),
        terminal,
        events: initial,
      };
    });
  }

  async startConversation(
    input: PersistentGenerationInput,
    options: StartPersistentOptions = {},
  ): Promise<PersistentGenerationCreated> {
    await this.initialize();
    const parsed = persistentGenerationInputSchema.safeParse(input);
    if (!parsed.success) {
      throw persistenceError(AppError.validation('Request validation failed'), 'none');
    }
    if (this.closed) throw persistenceError(AppError.providerUnavailable(), 'none');
    const conversationId = parsed.data.conversationId;
    const providerId = parsed.data.providerId ?? this.providerId;
    const submission = await this.storage.withConversationLock(conversationId, async () => {
      let reservationToken: string | null = null;
      let userMessageId: string | null = null;
      let userAppended = false;
      let validated: ValidatedProviderModel | null = null;
      try {
        // Parent validity and active-work rejection precede cap/reservation.
        await this.storage.readLocked(conversationId);
        this.assertNoActive(conversationId);
        validated = await this.validateModel(parsed.data.model, 'none', providerId);
        if (this.closed) throw AppError.providerUnavailable();
        reservationToken = await this.coordinator.queue.run(async () => {
          if (this.closed) throw AppError.providerUnavailable();
          // The requester retains its conversation lock while waiting for and
          // holding the cap queue. Revalidate parent and active work after the
          // wait; discovery is repeated before capacity rejection and dispatch.
          await this.storage.readLocked(conversationId);
          this.assertNoActive(conversationId);
          if (this.closed) throw AppError.providerUnavailable();
          if (this.providerRegistry !== undefined || this.coordinator.count >= this.cap) {
            // Pair-aware submissions revalidate after every cap-queue wait.
            // At cap this also gives model/provider failure precedence over
            // capacity, including when an older attempt holds the last slot.
            validated = await this.validateModel(parsed.data.model, 'none', providerId);
          }
          if (this.coordinator.count >= this.cap) {
            throw AppError.generationCapacity({ persistence: 'none' });
          }
          const token = this.mintId();
          this.coordinator.reservations.set(token, {
            token,
            conversationId,
            conversationKey: this.conversationKey(conversationId),
            owner: this,
          });
          return token;
        });
        const acceptance = validated;
        if (acceptance === null) throw AppError.internal('Missing provider validation');
        userMessageId = this.mintId();
        const appended = await this.storage.appendUserMessageLocked(
          conversationId,
          parsed.data.content,
          userMessageId,
        );
        userAppended = true;
        let prompt;
        try {
          prompt = await assembleInitialPromptWithPolicy({
            conversation: appended.conversation,
            conversationId,
            newestUserMessageId: userMessageId,
            requestId: '',
            model: parsed.data.model,
            maxOutputTokens: this.maxOutputTokens,
            contextTokens: acceptance.contextTokens,
            countTokens: acceptance.countRequestTokens,
            logger: this.logger,
          });
        } catch (error) {
          if (error instanceof InitialContextTooLargeError) {
            throw AppError.contextTooLarge({
              persistence: 'user-appended',
              userMessageId,
            });
          }
          throw error;
        }
        if (this.closed) throw AppError.providerUnavailable();
        const id = this.mintId();
        const assistantMessageId = this.mintId();
        const request: ProviderChatRequest = {
          ...prompt.request,
          requestId: id,
          messages: prompt.request.messages.map((message) => ({ ...message })),
        };
        let acceptedCheckpoint: GenerationCheckpoint | null = null;
        if (this.durable) {
          if (this.durableStore === null) throw AppError.internal('Durable store is not configured');
          const initial: GenerationCheckpoint = {
            ownerId: this.storage.localUserId,
            conversationId,
            generationId: id,
            userMessageId,
            assistantMessageId,
            providerId: acceptance.providerId,
            model: parsed.data.model,
            state: GenerationState.PENDING,
            request: JSON.parse(JSON.stringify(request)) as unknown,
            serializedRequest: prompt.serializedBody,
            initialOutcome: 'accepted',
            canonicalPersisted: false,
            contentOrigin: 'live',
            persistenceConflict: null,
            epoch: 1,
            eventIdHighWater: 0,
            eventSkipRanges: [],
            walContentSnapshot: '',
            walReasoningSnapshot: '',
            walContentUtf8Bytes: 0,
            walReasoningUtf8Bytes: 0,
            walBytes: 0,
            tools: [],
          };
          try {
            acceptedCheckpoint = await this.durableStore.createCheckpoint(initial);
          } catch (error) {
            this.failDurable(error);
          }
        }
        const record: PersistentGenerationRecord = {
          id,
          ownerId: this.storage.localUserId,
          conversationId,
          userMessageId,
          assistantMessageId,
          providerId: acceptance.providerId,
          model: parsed.data.model,
          provider: acceptance.provider,
          timeoutMs: acceptance.timeoutMs,
          contextTokens: acceptance.contextTokens,
          capabilities: acceptance.capabilities,
          capabilitySources: acceptance.capabilitySources,
          countRequestTokens: acceptance.countRequestTokens,
          request,
          serializedRequest: prompt.serializedBody,
          state: GenerationState.PENDING,
          content: '',
          reasoning: '',
          createdAt: this.now(),
          lastEventId: 0,
          observers: new Set(),
          timeoutTimer: null,
          retentionTimer: null,
          contentNormalizer: new CanonicalBodyNormalizer(),
          reasoningNormalizer: new CanonicalBodyNormalizer(),
          tools: [],
          abortController: null,
          dispatchRegistered: false,
          deletionMarked: false,
          barrierStarted: false,
          acceptingDeltas: true,
          terminalNotificationEnqueued: false,
          terminalEvent: null,
          terminalPromise: null,
          terminalError: null,
          durable:
            acceptedCheckpoint === null
              ? undefined
              : {
                  checkpoint: acceptedCheckpoint,
                  normalizedContent: '',
                  normalizedReasoning: '',
                  appendChain: Promise.resolve(),
                  appendError: null,
                  ring: [],
                  observerQueues: new Map(),
                  recovered: false,
                  checkpointTimer: null,
                  terminalDto: null,
                },
        };
        // Conversion is atomic under conversation -> cap queue and leaves the
        // count unchanged: reservation out, accepted in-memory record in.
        await this.coordinator.queue.run(() => {
          this.records.set(id, record);
          this.coordinator.records.add(record);
          if (reservationToken !== null) this.coordinator.reservations.delete(reservationToken);
        });
        reservationToken = null;
        if (record.durable !== undefined) this.armDurableCheckpoint(record);
        this.armTimeout(record);
        return {
          record,
          created: createPersistentGenerationCreated(id, userMessageId, assistantMessageId),
        };
      } catch (error) {
        if (reservationToken !== null) {
          const token = reservationToken;
          await this.coordinator.queue.run(() => {
            this.coordinator.reservations.delete(token);
          });
        }
        if (error instanceof AppError) {
          if (error.code === ErrorCode.CONTEXT_TOO_LARGE) throw error;
          throw persistenceError(
            error,
            userAppended && userMessageId !== null ? 'user-appended' : 'none',
            userMessageId ?? undefined,
          );
        }
        throw persistenceError(
          error,
          userAppended && userMessageId !== null ? 'user-appended' : 'none',
          userMessageId ?? undefined,
        );
      }
    });

    // The response attempt is explicitly before the provider microtask.  A
    // lost/throwing response never cancels the already accepted record.
    try {
      const responseAttempt = options.afterAccept?.(submission.created);
      // Express' response attempt is synchronous.  Never await a lost or
      // never-settling response promise before starting accepted work.
      if (responseAttempt instanceof Promise) {
        void responseAttempt.catch((error: unknown) => {
          this.logger?.warn('generation acceptance response failed', { err: error });
        });
      }
    } catch (error) {
      this.logger?.warn('generation acceptance response failed', { err: error });
    }
    queueMicrotask(() => {
      void this.run(submission.record).catch((error: unknown) => {
        this.logger?.error('generation execution failed', { err: error });
      });
    });
    return submission.created;
  }

  private async settleDurableAppends(record: PersistentGenerationRecord): Promise<void> {
    const durable = record.durable;
    if (durable === undefined) return;
    await durable.appendChain;
    if (isUncertainDurabilityError(durable.appendError)) this.failDurable(durable.appendError);
  }

  private armDurableCheckpoint(record: PersistentGenerationRecord): void {
    const durable = record.durable;
    if (durable === undefined || durable.checkpointTimer !== null) return;
    durable.checkpointTimer = setInterval(() => {
      void this.persistDurableCheckpoint(record, false, (current) => current).catch((error: unknown) => {
        this.logger?.error('generation checkpoint failed', { generationId: record.id, err: error });
      });
    }, this.checkpointMs);
    unrefTimer(durable.checkpointTimer);
  }

  private armTimeout(record: PersistentGenerationRecord): void {
    record.timeoutTimer = setTimeout(() => {
      record.timeoutTimer = null;
      record.terminalError ??= { code: ErrorCode.PROVIDER_TIMEOUT };
      record.abortController?.abort();
      void record.provider.cancel(record.id).catch(() => undefined);
      void this.finalize(record, GenerationState.TIMED_OUT).catch((error: unknown) => {
        this.logger?.error('generation timeout disposition failed', { err: error });
      });
    }, record.timeoutMs);
    unrefTimer(record.timeoutTimer);
  }

  private snapshot(record: PersistentGenerationRecord): GenerationSnapshot {
    const durable = record.durable;
    if (durable !== undefined) {
      const terminal = isTerminalGenerationState(record.state);
      const origin = durable.checkpoint.contentOrigin;
      return createGenerationSnapshot({
        generationId: record.id,
        assistantMessageId: record.assistantMessageId,
        model: record.model,
        state: record.state,
        content: origin === 'unpersisted' ? '' : record.content,
        reasoning: origin === 'unpersisted' ? '' : record.reasoning,
        coveredEventId: record.lastEventId,
        canonicalPersisted: durable.checkpoint.canonicalPersisted,
        contentOrigin: origin,
        persistenceConflict: durable.checkpoint.persistenceConflict,
        error: terminal ? record.terminalError : null,
        ...(this.providerRegistry !== undefined ? { providerId: record.providerId } : {}),
      });
    }
    return createGenerationSnapshot({
      generationId: record.id,
      assistantMessageId: record.assistantMessageId,
      model: record.model,
      state: record.state,
      content: record.content,
      reasoning: record.reasoning,
      ...(this.providerRegistry !== undefined
        ? { providerId: record.providerId, error: record.terminalError }
        : {}),
    });
  }

  getSnapshot(id: string): GenerationSnapshot {
    return this.snapshot(this.require(id));
  }

  private makeEvent(
    record: PersistentGenerationRecord,
    event: GenerationSseEvent['event'],
    data: GenerationSnapshot | { delta: string },
  ): GenerationSseEvent {
    record.lastEventId += 1;
    return { id: record.lastEventId, event, data };
  }

  private emit(
    record: PersistentGenerationRecord,
    event: 'content' | 'reasoning' | 'terminal',
    value: string | GenerationSnapshot,
  ): void {
    const data = typeof value === 'string' ? createGenerationDelta(value) : value;
    const sseEvent = this.makeEvent(record, event, data);
    if (event === 'terminal') record.terminalEvent = sseEvent;
    for (const observer of [...record.observers]) {
      try {
        observer.send(sseEvent);
      } catch {
        this.logger?.warn('generation observer write failed', { generationId: record.id });
      }
    }
    if (event === 'terminal') record.observers.clear();
  }

  observe(id: string, observer: GenerationObserver): GenerationObservation {
    const record = this.require(id);
    const snapshotEvent = this.makeEvent(record, 'snapshot', this.snapshot(record));
    const terminal = isTerminalGenerationState(record.state);
    if (!terminal) record.observers.add(observer);
    return { snapshotEvent, terminal };
  }

  terminalEvent(id: string): GenerationSseEvent {
    const record = this.require(id);
    if (record.terminalEvent !== null) return record.terminalEvent;
    if (record.durable !== undefined) {
      throw AppError.internal('Terminal event id has not been checkpointed');
    }
    return this.makeEvent(record, 'terminal', this.snapshot(record));
  }

  unobserve(id: string, observer: GenerationObserver): void {
    const record = this.records.get(id);
    record?.observers.delete(observer);
    record?.durable?.observerQueues.delete(observer);
  }

  private appendContent(record: PersistentGenerationRecord, delta: string): void {
    if (
      record.state !== GenerationState.STREAMING ||
      !record.acceptingDeltas ||
      record.deletionMarked ||
      delta.length === 0
    ) {
      return;
    }
    const durable = record.durable;
    try {
      record.contentNormalizer.push(delta);
      const current = record.contentNormalizer.current();
      if (durable !== undefined) {
        const suffix = current.slice(durable.normalizedContent.length);
        durable.normalizedContent = current;
        if (suffix.length > 0) this.enqueueDurableDelta(record, 'content', suffix);
      } else {
        const suffix = current.slice(record.content.length);
        record.content = current;
        if (suffix.length > 0) this.emit(record, 'content', suffix);
      }
    } catch {
      record.acceptingDeltas = false;
      record.terminalError = { code: ErrorCode.PROVIDER_ERROR };
      record.abortController?.abort();
      void this.finalize(record, GenerationState.FAILED).catch(() => undefined);
    }
  }

  private appendReasoning(record: PersistentGenerationRecord, delta: string): void {
    if (
      record.state !== GenerationState.STREAMING ||
      !record.acceptingDeltas ||
      record.deletionMarked ||
      delta.length === 0
    ) {
      return;
    }
    const durable = record.durable;
    try {
      record.reasoningNormalizer.push(delta);
      const current = record.reasoningNormalizer.current();
      if (durable !== undefined) {
        const suffix = current.slice(durable.normalizedReasoning.length);
        durable.normalizedReasoning = current;
        if (suffix.length > 0) this.enqueueDurableDelta(record, 'reasoning', suffix);
      } else {
        const suffix = current.slice(record.reasoning.length);
        record.reasoning = current;
        if (suffix.length > 0) this.emit(record, 'reasoning', suffix);
      }
    } catch {
      record.acceptingDeltas = false;
      record.terminalError = { code: ErrorCode.PROVIDER_ERROR };
      record.abortController?.abort();
      void this.finalize(record, GenerationState.FAILED).catch(() => undefined);
    }
  }

  private async run(record: PersistentGenerationRecord): Promise<void> {
    if (this.closed || record.barrierStarted || isTerminalGenerationState(record.state)) return;
    if (record.deletionMarked) {
      await this.finalize(record, GenerationState.CANCELLED);
      return;
    }
    let dispatch = false;
    let dispatchProvider: Provider | null = null;
    let dispatchError: unknown = null;
    let deletionWon = false;
    try {
      await this.storage.withConversationLock(record.conversationId, async () => {
        if (record.barrierStarted || isTerminalGenerationState(record.state)) return;
        if (record.deletionMarked) {
          deletionWon = true;
          return;
        }
        try {
          // Existence/deletion/validity, pair recheck, exact-body budget,
          // signal arming, and registration are one dispatch critical section.
          // Every future tool dispatch must use this same locked recheck.
          await this.storage.readLocked(record.conversationId);
          const validated = await this.validateModel(record.model, 'dispatch', record.providerId);
          const tokenCount = await validated.countRequestTokens(record.serializedRequest);
          if (tokenCount > validated.contextTokens - this.maxOutputTokens) {
            throw AppError.contextTooLarge();
          }
          record.provider = validated.provider;
          record.contextTokens = validated.contextTokens;
          record.capabilities = validated.capabilities;
          record.capabilitySources = validated.capabilitySources;
          record.countRequestTokens = validated.countRequestTokens;
          dispatchProvider = validated.provider;
          // Cancellation/finalization does not need the conversation lock to
          // freeze output, so recheck it after discovery as well.
          if (record.barrierStarted || isTerminalGenerationState(record.state)) return;
          if (record.deletionMarked) {
            deletionWon = true;
            return;
          }
          record.state = GenerationState.STREAMING;
          record.abortController = new AbortController();
          record.dispatchRegistered = true;
          dispatch = true;
        } catch (error) {
          dispatchError = error;
        }
      });
    } catch (error) {
      dispatchError = error;
    }
    if (record.barrierStarted || isTerminalGenerationState(record.state)) return;
    if (deletionWon || record.deletionMarked) {
      record.dispatchRegistered = false;
      await this.finalize(record, GenerationState.CANCELLED);
      return;
    }
    if (!dispatch) {
      if (isAppError(dispatchError)) record.terminalError = { code: dispatchError.code };
      else if (dispatchError !== null) {
        record.terminalError = { code: normalizeProviderError(dispatchError).code };
      }
      await this.finalize(record, GenerationState.FAILED);
      return;
    }
    const provider = dispatchProvider ?? record.provider;
    const controller = record.abortController;
    if (
      record.barrierStarted ||
      record.deletionMarked ||
      isTerminalGenerationState(record.state) ||
      controller?.signal.aborted
    ) {
      record.dispatchRegistered = false;
      if (!record.barrierStarted && !isTerminalGenerationState(record.state)) {
        await this.finalize(
          record,
          record.deletionMarked || controller?.signal.aborted
            ? GenerationState.CANCELLED
            : GenerationState.FAILED,
        );
      }
      return;
    }
    if (record.durable !== undefined) {
      // Ordinary non-terminal transitions may degrade only on known intact
      // pre-commit failures; uncertain outcomes escape before provider I/O.
      await this.persistDurableCheckpoint(record, false, (current) => ({
        ...current,
        state: GenerationState.STREAMING,
      }));
    }
    try {
      await provider.streamChat(
        {
          ...record.request,
          messages: record.request.messages.map((message) => ({ ...message })),
          signal: controller?.signal,
        },
        {
          onContent: (delta) => this.appendContent(record, delta),
          onReasoning: (delta) => this.appendReasoning(record, delta),
        },
      );
      await this.settleDurableAppends(record);
      record.dispatchRegistered = false;
      if (record.durable?.appendError != null) {
        await this.finalize(record, GenerationState.FAILED);
        return;
      }
      if (record.barrierStarted || isTerminalGenerationState(record.state)) return;
      if (record.deletionMarked) {
        await this.finalize(record, GenerationState.CANCELLED);
        return;
      }
      await this.finalize(record, GenerationState.COMPLETED);
    } catch (error) {
      await this.settleDurableAppends(record);
      record.dispatchRegistered = false;
      if (record.barrierStarted || isTerminalGenerationState(record.state)) return;
      if (record.deletionMarked) {
        await this.finalize(record, GenerationState.CANCELLED);
        return;
      }
      const normalized = normalizeProviderError(error);
      record.terminalError = { code: normalized.code };
      await this.finalize(
        record,
        normalized.code === ErrorCode.PROVIDER_TIMEOUT
          ? GenerationState.TIMED_OUT
          : GenerationState.FAILED,
      );
    }
  }

  private flushNormalizer(record: PersistentGenerationRecord, kind: 'content' | 'reasoning'): void {
    const normalizer = kind === 'content' ? record.contentNormalizer : record.reasoningNormalizer;
    const durable = record.durable;
    const previous = durable
      ? kind === 'content'
        ? durable.normalizedContent
        : durable.normalizedReasoning
      : kind === 'content'
        ? record.content
        : record.reasoning;
    try {
      const current = normalizer.end();
      const suffix = current.slice(previous.length);
      if (durable !== undefined) {
        if (kind === 'content') durable.normalizedContent = current;
        else durable.normalizedReasoning = current;
        if (suffix.length > 0) this.enqueueDurableDelta(record, kind, suffix);
      } else {
        if (kind === 'content') record.content = current;
        else record.reasoning = current;
        if (suffix.length > 0) this.emit(record, kind, suffix);
      }
    } catch {
      // Keep the already valid prefix and fail the parent; never emit the
      // unpaired suffix or turn it into canonical content.
      record.terminalError = { code: ErrorCode.PROVIDER_ERROR };
    }
  }

  private completeTerminal(
    record: PersistentGenerationRecord,
    state: TerminalGenerationState,
    noWrite: boolean,
  ): GenerationSnapshot {
    if (record.terminalNotificationEnqueued) return this.snapshot(record);
    const terminalAt = this.now();
    validTerminalAt(terminalAt);
    if (noWrite) {
      record.content = '';
      record.reasoning = '';
    }
    record.terminalAt = terminalAt;
    record.state = state;
    record.acceptingDeltas = false;
    if (record.timeoutTimer !== null) clearTimeout(record.timeoutTimer);
    if (record.retentionTimer !== null) clearTimeout(record.retentionTimer);
    record.timeoutTimer = null;
    record.retentionTimer = null;
    const snapshot = this.snapshot(record);
    record.terminalNotificationEnqueued = true;
    this.emit(record, 'terminal', snapshot);
    return snapshot;
  }

  private async completeDurableTerminalLocked(
    record: PersistentGenerationRecord,
    intent: OutcomeIntent | RecoveryIntent,
    noWriteCause: NoWriteCause | null,
    drains: Array<[GenerationObserver, DurableObserverQueue]>,
  ): Promise<GenerationSnapshot> {
    const durable = record.durable;
    if (durable === undefined) throw new TypeError('Durable record required');
    const mapping = noWriteCause === null ? null : NO_WRITE_DISPOSITIONS[noWriteCause];
    const state = mapping?.state ?? intent.winningState;
    const error = mapping ? { code: mapping.code } : intent.rootError;
    const conflict: PersistenceConflict | null = mapping && noWriteCause
      ? { kind: noWriteCause, safeCode: mapping.code }
      : null;
    const terminalAt = durable.checkpoint.terminalAt ?? record.terminalAt ?? this.now();
    validTerminalAt(terminalAt);
    const highWater = Math.max(
      record.lastEventId,
      durable.checkpoint.eventIdHighWater,
      durable.checkpoint.terminalEventId ?? 0,
    );
    const terminalId = durable.checkpoint.terminalEventId ?? highWater + 1;
    if (!Number.isSafeInteger(terminalId) || terminalId < 1) {
      throw new DurableIOError('terminal id allocation', true, new Error('event id overflow'));
    }
    const canonical = noWriteCause === null;
    await this.persistDurableCheckpoint(
      record,
      true,
      (current) => {
        const next: GenerationCheckpoint = {
          ...current,
          state,
          pendingCommit: undefined,
          outcome: 'tools' in intent ? undefined : intent,
          recoveryIntent: 'tools' in intent ? intent : undefined,
          canonicalPersisted: canonical,
          contentOrigin: canonical ? 'canonical' : 'unpersisted',
          persistenceConflict: conflict,
          noWriteCause: noWriteCause ?? undefined,
          terminalEventId: terminalId,
          terminalAt,
          eventIdHighWater: Math.max(highWater, terminalId),
          content: canonical ? record.content : '',
          reasoning: canonical ? record.reasoning : '',
        };
        validateCheckpointRecordClass(next, 'live-terminal');
        return next;
      },
      true,
    );
    record.state = state;
    record.terminalAt = terminalAt;
    record.terminalError = error;
    record.acceptingDeltas = false;
    if (!canonical) {
      record.content = '';
      record.reasoning = '';
    }
    if (record.timeoutTimer !== null) clearTimeout(record.timeoutTimer);
    if (record.retentionTimer !== null) clearTimeout(record.retentionTimer);
    if (durable.checkpointTimer !== null) clearInterval(durable.checkpointTimer);
    record.timeoutTimer = null;
    record.retentionTimer = null;
    durable.checkpointTimer = null;
    const dto = createGenerationTerminalEvent({
      generationId: record.id,
      assistantMessageId: record.assistantMessageId,
      model: record.model,
      state,
      coveredEventId: terminalId,
      canonicalPersisted: canonical,
      contentOrigin: canonical ? 'canonical' : 'unpersisted',
      persistenceConflict: conflict,
      error,
    });
    durable.terminalDto = dto;
    record.terminalEvent = { id: terminalId, event: 'terminal', data: dto };
    // The durable checkpoint above is the notification barrier. Only now may
    // the immutable status/metadata-only event enter process-local queues.
    record.terminalNotificationEnqueued = true;
    drains.push(...this.queueDurableEvent(record, record.terminalEvent));
    record.barrierStarted = false;
    return this.snapshot(record);
  }

  private finalizeDurable(
    record: PersistentGenerationRecord,
    requestedState: TerminalGenerationState,
  ): Promise<GenerationSnapshot> {
    if (record.terminalNotificationEnqueued) return Promise.resolve(this.snapshot(record));
    if (record.terminalPromise !== null) return record.terminalPromise;
    const durable = record.durable;
    const store = this.durableStore;
    if (durable === undefined || store === null) {
      return Promise.reject(new TypeError('Durable record required'));
    }
    record.barrierStarted = true;
    record.acceptingDeltas = false;
    const drains: Array<[GenerationObserver, DurableObserverQueue]> = [];
    record.terminalPromise = (async () => {
      this.flushNormalizer(record, 'content');
      this.flushNormalizer(record, 'reasoning');
      await this.settleDurableAppends(record);
      if (durable.appendError !== null) requestedState = GenerationState.FAILED;
      const result = await this.storage.withConversationLock(record.conversationId, async () => {
        if (record.terminalNotificationEnqueued) return this.snapshot(record);
        let parent: Conversation | null = null;
        let parentError: unknown = null;
        try {
          parent = await this.storage.readLocked(record.conversationId);
        } catch (error) {
          parentError = error;
        }
        if (parentError !== null && !isAppError(parentError)) throw parentError;
        const deleted =
          record.deletionMarked ||
          (isAppError(parentError) && parentError.code === ErrorCode.NOT_FOUND);
        const malformed =
          isAppError(parentError) && parentError.code === ErrorCode.CONVERSATION_MALFORMED;
        const parentCause: NoWriteCause | null = deleted
          ? 'parent_deleted'
          : malformed
            ? 'malformed_parent'
            : null;
        let winningState = requestedState;
        let rootError = record.terminalError;
        if (winningState === GenerationState.COMPLETED && rootError !== null) {
          winningState = GenerationState.FAILED;
        }
        const activeTools = durable.checkpoint.tools.some((tool) => tool.status === 'active');
        if (winningState === GenerationState.COMPLETED && activeTools) {
          winningState = GenerationState.FAILED;
          rootError ??= { code: ErrorCode.INTERNAL };
        }
        const parentMapping = parentCause === null ? null : NO_WRITE_DISPOSITIONS[parentCause];
        if (parentMapping !== null) winningState = parentMapping.state;
        const intent: OutcomeIntent = parentCause === null
          ? canonicalOutcome(winningState, rootError)
          : noWriteOutcome(winningState, rootError, parentCause);
        const frozenTools = durable.checkpoint.tools.map((tool) => ({
          ...tool,
          status: tool.status === 'active'
            ? winningState === GenerationState.COMPLETED
              ? 'failed'
              : winningState
            : tool.status,
        })) as CheckpointToolRecord[];
        return store.withGenerationLock(record.id, async () => {
          // Mandatory entry checkpoint: no outcome is externally commitPending
          // until this write has completed successfully.
          await this.persistDurableCheckpoint(
            record,
            true,
            (current) => {
              const next: GenerationCheckpoint = {
                ...current,
                state: GenerationState.COMMIT_PENDING,
                pendingCommit: intent.winningState,
                outcome: intent,
                recoveryIntent: undefined,
                tools: current.tools,
                canonicalPersisted: false,
                contentOrigin: parentCause === null ? 'live' : 'unpersisted',
                persistenceConflict:
                  parentCause === null || parentMapping === null
                    ? null
                    : { kind: parentCause, safeCode: parentMapping.code },
                noWriteCause: parentCause ?? undefined,
              };
              validateCheckpointRecordClass(next, 'live-commit-pending');
              return next;
            },
            true,
          );
          record.state = GenerationState.COMMIT_PENDING;
          if (JSON.stringify(frozenTools) !== JSON.stringify(durable.checkpoint.tools)) {
            await this.persistDurableCheckpoint(
              record,
              true,
              (current) => ({ ...current, tools: frozenTools }),
              true,
            );
          }
          record.tools = frozenTools.map(toolBlock);
          if (parentCause !== null) {
            return this.completeDurableTerminalLocked(record, intent, parentCause, drains);
          }
          const assistant: AssistantBlock = {
            type: 'assistant',
            id: record.assistantMessageId,
            body: record.content,
            status: terminalStatus(intent.winningState),
            provider: record.providerId,
            model: record.model,
          };
          try {
            const appended = await this.storage.appendTerminalLocked(record.conversationId, {
              assistant,
              reasoning:
                record.reasoning.length > 0
                  ? { type: 'reasoning', id: record.assistantMessageId, body: record.reasoning }
                  : undefined,
              tools: frozenTools.map(toolBlock),
              autoTitle: intent.winningState === GenerationState.COMPLETED,
            });
            const canonicalAssistant = appended.conversation.messages.find(
              (message) => message.type === 'assistant' && message.id === record.assistantMessageId,
            );
            const canonicalReasoning = appended.conversation.messages.find(
              (message) => message.type === 'reasoning' && message.id === record.assistantMessageId,
            );
            record.content = canonicalAssistant?.body ?? record.content;
            record.reasoning = canonicalReasoning?.body ?? record.reasoning;
            return this.completeDurableTerminalLocked(record, intent, null, drains);
          } catch (error) {
            let cause: NoWriteCause;
            if (isAppError(error)) {
              cause =
                error.code === ErrorCode.NOT_FOUND
                  ? 'parent_deleted'
                  : error.code === ErrorCode.CONVERSATION_MALFORMED
                    ? 'malformed_parent'
                    : 'group_conflict';
            } else {
              // Distinguish a proven pre-rename failure from an uncertain
              // rename by reading the canonical group before choosing no-write.
              try {
                const current = await this.storage.readLocked(record.conversationId);
                const groupExists = current.messages.some(
                  (message) =>
                    message.id === record.assistantMessageId ||
                    (message.type === 'tool' && message.assistantId === record.assistantMessageId),
                );
                if (groupExists) {
                  this.failDurable(new DurableIOError('Markdown rename', true, error));
                }
              } catch (readError) {
                if (isUncertainDurabilityError(readError)) throw readError;
                this.failDurable(new DurableIOError('Markdown rename', true, readError));
              }
              cause = 'canonical_write_failed';
            }
            const mapping = NO_WRITE_DISPOSITIONS[cause];
            const conflictIntent = noWriteOutcome(mapping.state, intent.rootError, cause);
            // The sole live preterminal update changes disposition only for a
            // proven canonical write failure; conflict parents use their exact
            // accepted-generation no-write mapping.
            await this.persistDurableCheckpoint(
              record,
              true,
              (current) => ({
                ...current,
                outcome: conflictIntent,
                noWriteCause: cause,
                contentOrigin: 'unpersisted',
                persistenceConflict: { kind: cause, safeCode: mapping.code },
              }),
              true,
            );
            return this.completeDurableTerminalLocked(record, conflictIntent, cause, drains);
          }
        });
      });
      for (const [observer, queue] of drains) this.drainDurableQueue(record, observer, queue);
      if (this.housekeepingEnabled) {
        void this.runHousekeeping().catch((error: unknown) => {
          this.logger?.error('generation housekeeping failed', { err: error });
        });
      }
      return result;
    })().catch((error: unknown) => {
      if (isUncertainDurabilityError(error) || record.state === GenerationState.COMMIT_PENDING) {
        this.closed = true;
        this.onUncertain?.(error);
      }
      throw error;
    });
    return record.terminalPromise;
  }

  private finalize(
    record: PersistentGenerationRecord,
    requestedState: TerminalGenerationState,
  ): Promise<GenerationSnapshot> {
    if (record.durable !== undefined) return this.finalizeDurable(record, requestedState);
    if (record.terminalNotificationEnqueued) return Promise.resolve(this.snapshot(record));
    if (record.terminalPromise !== null) return record.terminalPromise;
    // Freeze output before the first await. Otherwise a provider delta could
    // slip in while the terminal barrier waits for its parent read or lock.
    record.barrierStarted = true;
    record.acceptingDeltas = false;
    record.terminalPromise = this.storage
      .withConversationLock(record.conversationId, async () => {
        if (record.terminalNotificationEnqueued) return this.snapshot(record);
        let parent: Conversation | null = null;
        let parentError: unknown = null;
        try {
          parent = await this.storage.readLocked(record.conversationId);
        } catch (error) {
          parentError = error;
        }
        if (parentError !== null && !isAppError(parentError)) throw parentError;
        const deleted =
          record.deletionMarked ||
          (isAppError(parentError) && parentError.code === ErrorCode.NOT_FOUND);
        const malformed =
          isAppError(parentError) && parentError.code === ErrorCode.CONVERSATION_MALFORMED;
        record.barrierStarted = true;
        record.acceptingDeltas = false;
        if (deleted || malformed || parent === null) {
          return this.completeTerminal(
            record,
            deleted ? GenerationState.CANCELLED : GenerationState.FAILED,
            true,
          );
        }
        this.flushNormalizer(record, 'content');
        this.flushNormalizer(record, 'reasoning');
        const state =
          record.terminalError !== null && requestedState === GenerationState.COMPLETED
            ? GenerationState.FAILED
            : requestedState;
        const assistant: AssistantBlock = {
          type: 'assistant',
          id: record.assistantMessageId,
          body: record.content,
          status: terminalStatus(state),
          provider: record.providerId,
          model: record.model,
        };
        try {
          await this.storage.appendTerminalLocked(record.conversationId, {
            assistant,
            reasoning:
              record.reasoning.length > 0
                ? { type: 'reasoning', id: record.assistantMessageId, body: record.reasoning }
                : undefined,
            tools: record.tools,
            autoTitle: state === GenerationState.COMPLETED,
          });
        } catch (error) {
          if (isAppError(error)) {
            return this.completeTerminal(record, GenerationState.FAILED, true);
          }
          // Unknown/uncertain I/O is not converted into false terminal success.
          throw error;
        }
        return this.completeTerminal(record, state, false);
      })
      .then((snapshot) => {
        if (this.housekeepingEnabled) {
          void this.runHousekeeping().catch((error: unknown) => {
            this.logger?.error('generation housekeeping failed', { err: error });
          });
        }
        return snapshot;
      });
    return record.terminalPromise;
  }

  async cancel(id: string): Promise<GenerationSnapshot> {
    const record = this.require(id);
    if (isTerminalGenerationState(record.state)) return this.snapshot(record);
    record.abortController?.abort();
    void record.provider.cancel(id).catch(() => undefined);
    return this.finalize(record, GenerationState.CANCELLED);
  }

  /** Disable uses the same first-guarded-terminal path as explicit cancel. */
  async cancelAll(): Promise<void> {
    await Promise.all(
      [...this.records.values()]
        .filter((record) => !isTerminalGenerationState(record.state))
        .map((record) => this.cancel(record.id)),
    );
  }

  private handleDeletionMark(conversationId: string): void {
    const key = this.conversationKey(conversationId);
    for (const { owner, record } of this.coordinatedRecords()) {
      if (
        owner.conversationKey(record.conversationId) !== key ||
        record.deletionMarked ||
        record.terminalNotificationEnqueued
      ) {
        continue;
      }
      record.deletionMarked = true;
      record.acceptingDeltas = false;
      record.abortController?.abort();
      void record.provider.cancel(record.id).catch(() => undefined);
      if (record.terminalPromise === null) {
        void owner.finalize(record, GenerationState.CANCELLED).catch((error: unknown) => {
          owner.logger?.error('deletion disposition failed', { err: error });
        });
      }
    }
  }

  /** Housekeeping uses cap queue -> victim record, never a conversation lock. */
  async runHousekeeping(): Promise<void> {
    const now = this.now();
    validTerminalAt(now);
    await this.coordinator.queue.run(() => {
      const all = this.coordinatedRecords();
      // Validate the complete candidate set before the first eviction.  An
      // invalid optional timestamp aborts this housekeeping operation rather
      // than permitting a partial or incorrectly ordered sweep.
      for (const { record } of all) {
        if (record.terminalAt !== undefined) validTerminalAt(record.terminalAt);
      }
      const terminalRecords = all
        .filter(({ record }) => isTerminalGenerationState(record.state))
        .sort((left, right) => {
          const leftAt = left.record.terminalAt ?? 0;
          const rightAt = right.record.terminalAt ?? 0;
          if (leftAt !== rightAt) return leftAt - rightAt;
          return left.record.id < right.record.id ? -1 : left.record.id > right.record.id ? 1 : 0;
        });
      for (const { owner, record } of terminalRecords) {
        if (record.terminalAt === undefined) continue;
        if (now - record.terminalAt >= owner.retentionMs) owner.evict(record);
      }
      // Only independent housekeeping may relieve an over-cap state, and only
      // with terminal victims in the same global order.  Active work is never
      // cancelled or selected as a victim.
      while (this.coordinator.count > this.cap) {
        const victim = terminalRecords.find(
          ({ owner, record }) =>
            record.terminalAt !== undefined && owner.records.get(record.id) === record,
        );
        if (victim === undefined) break;
        victim.owner.evict(victim.record);
      }
    });
  }

  evictExpired(): void {
    void this.runHousekeeping().catch((error: unknown) => {
      this.logger?.error('generation housekeeping failed', { err: error });
    });
  }

  private evict(record: PersistentGenerationRecord): void {
    if (!isTerminalGenerationState(record.state) || this.records.get(record.id) !== record) return;
    if (record.timeoutTimer !== null) clearTimeout(record.timeoutTimer);
    if (record.retentionTimer !== null) clearTimeout(record.retentionTimer);
    record.timeoutTimer = null;
    record.retentionTimer = null;
    record.observers.clear();
    this.records.delete(record.id);
    this.coordinator.records.delete(record);
    this.evictedIds.push(record.id);
  }

  /**
   * Test-only model of the explicit Phase 3 crash boundary.  Production has
   * no durable recovery claim and never calls this method.
   */
  simulateProcessCrash(): void {
    this.closed = true;
    if (this.housekeepingTimer !== null) clearInterval(this.housekeepingTimer);
    for (const record of this.records.values()) {
      record.abortController?.abort();
      if (record.timeoutTimer !== null) clearTimeout(record.timeoutTimer);
      if (record.retentionTimer !== null) clearTimeout(record.retentionTimer);
    }
    this.releaseCoordinatorOwnership();
    this.records.clear();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.housekeepingTimer !== null) clearInterval(this.housekeepingTimer);
    for (const record of [...this.records.values()]) {
      record.abortController?.abort();
      void record.provider.cancel(record.id).catch(() => undefined);
      if (record.timeoutTimer !== null) clearTimeout(record.timeoutTimer);
      if (record.retentionTimer !== null) clearTimeout(record.retentionTimer);
      record.timeoutTimer = null;
      record.retentionTimer = null;
      if (!isTerminalGenerationState(record.state)) {
        void this.finalize(record, GenerationState.CANCELLED).catch(() => undefined);
      }
    }
  }

  private releaseCoordinatorOwnership(): void {
    for (const record of this.records.values()) this.coordinator.records.delete(record);
    for (const [token, reservation] of this.coordinator.reservations) {
      if (reservation.owner === this) this.coordinator.reservations.delete(token);
    }
    this.coordinator.owners.delete(this);
  }

  async closeAsync(): Promise<void> {
    this.close();
    await Promise.allSettled(
      [...this.records.values()].map((record) => record.terminalPromise ?? Promise.resolve()),
    );
    this.releaseCoordinatorOwnership();
  }
}

export type GenerationRouteManager = GenerationManager | PersistentGenerationManager;
export type { GenerationObserver, GenerationObservation, GenerationCreated };
