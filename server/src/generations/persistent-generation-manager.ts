import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ErrorCode } from '@shared/errors';
import {
  createGenerationDelta,
  createGenerationSnapshot,
  createPersistentGenerationCreated,
  GenerationState,
  isTerminalGenerationState,
  type GenerationCreated,
  type GenerationSseEvent,
  type GenerationSnapshot,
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
  terminalEvent: GenerationSseEvent | null;
  terminalPromise: Promise<GenerationSnapshot> | null;
  terminalError: { code: string } | null;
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
  private readonly records = new Map<string, PersistentGenerationRecord>();
  private readonly usedIds = new Set<string>();
  /** Process-local diagnostic only; never exposed by a route. */
  readonly evictedIds: string[] = [];
  private readonly housekeepingTimer: ReturnType<typeof setInterval> | null = null;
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
      this.cap <= 0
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
    if (record === undefined) throw AppError.generationNotFound();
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

  async startConversation(
    input: PersistentGenerationInput,
    options: StartPersistentOptions = {},
  ): Promise<PersistentGenerationCreated> {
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
        };
        // Conversion is atomic under conversation -> cap queue and leaves the
        // count unchanged: reservation out, accepted in-memory record in.
        await this.coordinator.queue.run(() => {
          this.records.set(id, record);
          this.coordinator.records.add(record);
          if (reservationToken !== null) this.coordinator.reservations.delete(reservationToken);
        });
        reservationToken = null;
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
    return this.makeEvent(record, 'terminal', this.snapshot(record));
  }

  unobserve(id: string, observer: GenerationObserver): void {
    this.records.get(id)?.observers.delete(observer);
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
    try {
      record.contentNormalizer.push(delta);
      const current = record.contentNormalizer.current();
      const suffix = current.slice(record.content.length);
      record.content = current;
      if (suffix.length > 0) this.emit(record, 'content', suffix);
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
    try {
      record.reasoningNormalizer.push(delta);
      const current = record.reasoningNormalizer.current();
      const suffix = current.slice(record.reasoning.length);
      record.reasoning = current;
      if (suffix.length > 0) this.emit(record, 'reasoning', suffix);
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
      record.dispatchRegistered = false;
      if (record.barrierStarted || isTerminalGenerationState(record.state)) return;
      if (record.deletionMarked) {
        await this.finalize(record, GenerationState.CANCELLED);
        return;
      }
      await this.finalize(record, GenerationState.COMPLETED);
    } catch (error) {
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
    const previous = kind === 'content' ? record.content : record.reasoning;
    try {
      const current = normalizer.end();
      const suffix = current.slice(previous.length);
      if (kind === 'content') record.content = current;
      else record.reasoning = current;
      if (suffix.length > 0) this.emit(record, kind, suffix);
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

  private finalize(
    record: PersistentGenerationRecord,
    requestedState: TerminalGenerationState,
  ): Promise<GenerationSnapshot> {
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
