import { randomUUID } from 'node:crypto';

import { ErrorCode } from '@shared/errors';
import {
  createGenerationCreated,
  createGenerationDelta,
  createGenerationSnapshot,
  GenerationState,
  isTerminalGenerationState,
  type GenerationCreated,
  type GenerationMessage,
  type GenerationSseEvent,
  type GenerationSnapshot,
  type ModelInfo,
} from '@shared/generation';

import { MAX_TIMER_MS } from '../config';
import { AppError } from '../errors/app-error';
import type { Logger } from '../logger';
import {
  ProviderError,
  normalizeProviderError,
  providerErrorToAppError,
} from '../providers/errors';
import type { Provider } from '../providers/types';

export interface GenerationManagerOptions {
  provider: Provider | null;
  timeoutMs?: number;
  maxOutputTokens?: number;
  defaultContextTokens?: number;
  retentionMs?: number;
  cap?: number;
  now?: () => number;
  idFactory?: () => string;
  logger?: Logger;
}

export interface GenerationObserver {
  send(event: GenerationSseEvent): void;
}

export interface GenerationObservation {
  snapshotEvent: GenerationSseEvent;
  terminal: boolean;
  /** Phase 6 ordered initial queue; legacy adapters omit it. */
  events?: GenerationSseEvent[];
}

interface GenerationRecord {
  id: string;
  assistantMessageId: string;
  model: string;
  messages: GenerationMessage[];
  state: GenerationState;
  content: string;
  reasoning: string;
  createdAt: number;
  terminalAt: number | null;
  lastEventId: number;
  observers: Set<GenerationObserver>;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  retentionTimer: ReturnType<typeof setTimeout> | null;
}

export interface StartGenerationInput {
  model: string;
  messages: GenerationMessage[];
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  timer.unref?.();
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

/**
 * Owns all in-memory generation state. The only state write is transition();
 * provider callbacks and HTTP handlers cannot independently mark a generation
 * terminal. Observers are deliberately not ownership/lifecycle handles.
 */
export class GenerationManager {
  readonly maxOutputTokens: number;
  readonly defaultContextTokens: number;
  private readonly provider: Provider | null;
  private readonly timeoutMs: number;
  private readonly retentionMs: number;
  private readonly cap: number;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly logger: Logger | undefined;
  private readonly records = new Map<string, GenerationRecord>();
  private enforcingCap = false;
  private closed = false;

  constructor(options: GenerationManagerOptions) {
    this.provider = options.provider;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.maxOutputTokens = options.maxOutputTokens ?? 2_048;
    this.defaultContextTokens = options.defaultContextTokens ?? 4_096;
    this.retentionMs = options.retentionMs ?? 3_600_000;
    this.cap = options.cap ?? 100;
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    this.logger = options.logger;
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
  }

  get size(): number {
    return this.records.size;
  }

  async listModels(): Promise<ModelInfo[]> {
    if (this.provider === null) {
      throw AppError.providerUnavailable();
    }
    try {
      const models = await this.provider.listModels();
      if (!Array.isArray(models)) {
        throw new ProviderError(ErrorCode.PROVIDER_ERROR);
      }
      const ids = new Set<string>();
      return models.map((model) => {
        if (
          typeof model !== 'object' ||
          model === null ||
          typeof model.id !== 'string' ||
          model.id.length === 0 ||
          model.id.length > 256 ||
          hasControlCharacters(model.id) ||
          ids.has(model.id) ||
          (model.contextLength !== undefined &&
            (!Number.isInteger(model.contextLength) || model.contextLength <= 0))
        ) {
          throw new ProviderError(ErrorCode.PROVIDER_ERROR);
        }
        ids.add(model.id);
        return model.contextLength === undefined
          ? { id: model.id }
          : { id: model.id, contextLength: model.contextLength };
      });
    } catch (error) {
      throw providerErrorToAppError(error);
    }
  }

  /** Validates the model before minting/returning a generation. */
  async start(input: StartGenerationInput): Promise<GenerationCreated> {
    if (this.closed) {
      throw AppError.providerUnavailable();
    }
    const models = await this.listModels();
    // Shutdown may have won while discovery was in flight. Never insert or
    // return an id that cannot run after the manager has closed.
    if (this.closed) {
      throw AppError.providerUnavailable();
    }
    if (!models.some((model) => model.id === input.model)) {
      throw AppError.modelNotFound();
    }
    if (this.provider === null) {
      throw AppError.providerUnavailable();
    }

    const id = this.mintId();
    const assistantMessageId = this.mintId();
    const record: GenerationRecord = {
      id,
      assistantMessageId,
      model: input.model,
      messages: input.messages.map((message) => ({
        role: message.role,
        content: message.content,
      })),
      state: GenerationState.PENDING,
      content: '',
      reasoning: '',
      createdAt: this.now(),
      terminalAt: null,
      lastEventId: 0,
      observers: new Set(),
      timeoutTimer: null,
      retentionTimer: null,
    };
    this.records.set(id, record);
    this.enforceCap(id);
    this.armTimeout(record);
    // Start after the POST handler has received the created DTO. No provider
    // callback can run before the record is in the map.
    queueMicrotask(() => void this.run(record));
    return createGenerationCreated(id, assistantMessageId);
  }

  getSnapshot(id: string): GenerationSnapshot {
    return this.snapshot(this.require(id));
  }

  /**
   * Atomically captures the reconnect snapshot and registers a live observer.
   * There is no await between these operations, so a terminal/content transition
   * cannot slip between the snapshot and subscription.
   */
  observe(id: string, observer: GenerationObserver): GenerationObservation {
    const record = this.require(id);
    const snapshotEvent = this.makeEvent(record, 'snapshot', this.snapshot(record));
    const terminal = isTerminalGenerationState(record.state);
    if (!terminal) {
      record.observers.add(observer);
    }
    return { snapshotEvent, terminal };
  }

  terminalEvent(id: string): GenerationSseEvent {
    const record = this.require(id);
    return this.makeEvent(record, 'terminal', this.snapshot(record));
  }

  unobserve(id: string, observer: GenerationObserver): void {
    this.records.get(id)?.observers.delete(observer);
  }

  /** Cancellation is idempotent and always wins/loses through transition(). */
  cancel(id: string): GenerationSnapshot {
    const record = this.require(id);
    if (!isTerminalGenerationState(record.state)) {
      this.transition(record, GenerationState.CANCELLED);
      this.cancelProvider(id);
    }
    return this.snapshot(record);
  }

  /** Removes expired terminal records; active records are never TTL-evicted. */
  evictExpired(): void {
    for (const record of [...this.records.values()]) {
      if (
        record.terminalAt !== null &&
        isTerminalGenerationState(record.state) &&
        this.now() - record.terminalAt >= this.retentionMs
      ) {
        this.evict(record);
      }
    }
  }

  /** Shuts down timers and aborts upstream work without involving SSE sockets. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const record of [...this.records.values()]) {
      if (!isTerminalGenerationState(record.state)) {
        this.transition(record, GenerationState.CANCELLED);
        this.cancelProvider(record.id);
      }
      if (record.retentionTimer !== null) {
        clearTimeout(record.retentionTimer);
        record.retentionTimer = null;
      }
    }
    this.records.clear();
  }

  private require(id: string): GenerationRecord {
    const record = this.records.get(id);
    if (record === undefined) {
      throw AppError.generationNotFound();
    }
    return record;
  }

  private mintId(): string {
    const id = this.idFactory();
    const inUse =
      this.records.has(id) ||
      [...this.records.values()].some((record) => record.assistantMessageId === id);
    if (typeof id !== 'string' || id.length === 0 || inUse) {
      throw new Error('Could not mint a unique generation id');
    }
    return id;
  }

  private snapshot(record: GenerationRecord): GenerationSnapshot {
    return createGenerationSnapshot({
      generationId: record.id,
      assistantMessageId: record.assistantMessageId,
      model: record.model,
      state: record.state,
      content: record.content,
      reasoning: record.reasoning,
    });
  }

  private makeEvent(
    record: GenerationRecord,
    event: GenerationSseEvent['event'],
    data: GenerationSnapshot | { delta: string },
  ): GenerationSseEvent {
    record.lastEventId += 1;
    return { id: record.lastEventId, event, data };
  }

  private emit(
    record: GenerationRecord,
    event: 'content' | 'reasoning' | 'terminal',
    value: string | GenerationSnapshot,
  ): void {
    const data = typeof value === 'string' ? createGenerationDelta(value) : value;
    const sseEvent = this.makeEvent(record, event, data);
    for (const observer of [...record.observers]) {
      try {
        observer.send(sseEvent);
      } catch {
        // A broken/disconnected observer must never alter generation state.
        this.logger?.warn('generation observer write failed', { generationId: record.id });
      }
    }
    if (event === 'terminal') {
      record.observers.clear();
    }
  }

  /** The single guarded state-transition function (INV-05). */
  private transition(record: GenerationRecord, next: GenerationState): boolean {
    const current = record.state;
    if (isTerminalGenerationState(current)) {
      return false;
    }
    const allowed =
      next === GenerationState.STREAMING
        ? current === GenerationState.PENDING
        : isTerminalGenerationState(next) &&
          (current === GenerationState.PENDING || current === GenerationState.STREAMING);
    if (!allowed) {
      return false;
    }

    record.state = next;
    if (!isTerminalGenerationState(next)) {
      return true;
    }

    record.terminalAt = this.now();
    if (record.timeoutTimer !== null) {
      clearTimeout(record.timeoutTimer);
      record.timeoutTimer = null;
    }
    // Terminal notification is emitted once because every later transition
    // returns at the guard above. Late deltas also check state before append.
    this.emit(record, 'terminal', this.snapshot(record));
    this.scheduleEviction(record);
    this.enforceCap();
    return true;
  }

  private appendContent(record: GenerationRecord, delta: string): void {
    if (record.state !== GenerationState.STREAMING || delta.length === 0) return;
    record.content += delta;
    this.emit(record, 'content', delta);
  }

  private appendReasoning(record: GenerationRecord, delta: string): void {
    if (record.state !== GenerationState.STREAMING || delta.length === 0) return;
    record.reasoning += delta;
    this.emit(record, 'reasoning', delta);
  }

  private async run(record: GenerationRecord): Promise<void> {
    if (this.closed || this.records.get(record.id) !== record) return;
    if (!this.transition(record, GenerationState.STREAMING)) return;
    const provider = this.provider;
    if (provider === null) {
      this.transition(record, GenerationState.FAILED);
      return;
    }
    try {
      await provider.streamChat(
        {
          requestId: record.id,
          model: record.model,
          messages: record.messages.map((message) => ({
            role: message.role,
            content: message.content,
          })),
          maxOutputTokens: this.maxOutputTokens,
        },
        {
          onContent: (delta) => this.appendContent(record, delta),
          onReasoning: (delta) => this.appendReasoning(record, delta),
        },
      );
      // If cancel/timeout won while the provider was finishing, this is a
      // no-op; late chunks are dropped by appendContent/appendReasoning.
      this.transition(record, GenerationState.COMPLETED);
    } catch (error) {
      if (isTerminalGenerationState(record.state)) return;
      const normalized = normalizeProviderError(error);
      this.transition(
        record,
        normalized.code === ErrorCode.PROVIDER_TIMEOUT
          ? GenerationState.TIMED_OUT
          : GenerationState.FAILED,
      );
    }
  }

  private armTimeout(record: GenerationRecord): void {
    record.timeoutTimer = setTimeout(() => {
      record.timeoutTimer = null;
      if (this.transition(record, GenerationState.TIMED_OUT)) {
        this.cancelProvider(record.id);
      }
    }, this.timeoutMs);
    unrefTimer(record.timeoutTimer);
  }

  private scheduleEviction(record: GenerationRecord): void {
    if (record.retentionTimer !== null) clearTimeout(record.retentionTimer);
    record.retentionTimer = setTimeout(() => {
      record.retentionTimer = null;
      if (
        this.records.get(record.id) === record &&
        record.terminalAt !== null &&
        isTerminalGenerationState(record.state)
      ) {
        // The timer itself is the TTL deadline; do not let a wall-clock jump
        // leave a terminal record retained forever.
        this.evict(record);
      }
    }, this.retentionMs);
    unrefTimer(record.retentionTimer);
  }

  private evict(record: GenerationRecord): void {
    if (record.timeoutTimer !== null) clearTimeout(record.timeoutTimer);
    if (record.retentionTimer !== null) clearTimeout(record.retentionTimer);
    record.timeoutTimer = null;
    record.retentionTimer = null;
    record.observers.clear();
    this.records.delete(record.id);
  }

  /**
   * Bounds all retained records. Terminal records are evicted oldest-first;
   * active records are only cancelled (through the same guard) when every
   * candidate is still active, rather than allowing unbounded memory growth.
   * A newly inserted record is protected during its own insertion pass.
   */
  private enforceCap(protectedId?: string): void {
    if (this.enforcingCap) return;
    this.enforcingCap = true;
    try {
      while (this.records.size > this.cap) {
        const ordered = [...this.records.values()].sort(
          (left, right) => left.createdAt - right.createdAt,
        );
        const candidates = ordered.filter((record) => record.id !== protectedId);
        const pool = candidates.length > 0 ? candidates : ordered;
        // Terminal-first: evict the oldest terminal record even when an
        // older active record exists; cancel active work only when no
        // terminal candidate remains.
        const victim = pool.find((record) => isTerminalGenerationState(record.state)) ?? pool[0];
        if (victim === undefined) break;
        if (!isTerminalGenerationState(victim.state)) {
          this.transition(victim, GenerationState.CANCELLED);
          this.cancelProvider(victim.id);
        }
        this.evict(victim);
      }
    } finally {
      this.enforcingCap = false;
    }
  }

  private cancelProvider(id: string): void {
    if (this.provider === null) return;
    try {
      const result = this.provider.cancel(id);
      void result.catch(() => {
        this.logger?.warn('provider cancellation failed', { generationId: id });
      });
    } catch {
      this.logger?.warn('provider cancellation failed', { generationId: id });
    }
  }
}
