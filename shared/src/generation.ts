/**
 * Phase 2 generation and model DTOs.
 *
 * These types are deliberately explicit: provider records, request messages,
 * credentials, and upstream response bodies are never spread into a response.
 * The browser only receives the small DTOs below.
 */

export const GenerationState = {
  PENDING: 'pending',
  STREAMING: 'streaming',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  TIMED_OUT: 'timed_out',
} as const;

export type GenerationState = (typeof GenerationState)[keyof typeof GenerationState];
export type TerminalGenerationState =
  | typeof GenerationState.COMPLETED
  | typeof GenerationState.CANCELLED
  | typeof GenerationState.FAILED
  | typeof GenerationState.TIMED_OUT;

export type GenerationRole = 'system' | 'user' | 'assistant';

export interface GenerationMessage {
  role: GenerationRole;
  content: string;
}

export interface ModelInfo {
  id: string;
  /** Discovered context length, when the provider exposes a valid value. */
  contextLength?: number;
}

export interface ModelsResponse {
  models: ModelInfo[];
}

export interface GenerationCreated {
  generationId: string;
  assistantMessageId: string;
}

/** Phase 3 adds the durable user id to the acceptance response. */
export interface PersistentGenerationCreated extends GenerationCreated {
  userMessageId: string;
}

export interface GenerationSnapshot {
  generationId: string;
  assistantMessageId: string;
  model: string;
  state: GenerationState;
  content: string;
  reasoning: string;
  /** Null while pending/streaming; otherwise the one terminal state. */
  terminalStatus: TerminalGenerationState | null;
}

export interface GenerationDelta {
  delta: string;
}

export type GenerationEventName = 'snapshot' | 'content' | 'reasoning' | 'terminal';

export interface GenerationSseEvent {
  id: number;
  event: GenerationEventName;
  data: GenerationSnapshot | GenerationDelta;
}

export function isTerminalGenerationState(
  state: GenerationState,
): state is TerminalGenerationState {
  return (
    state === GenerationState.COMPLETED ||
    state === GenerationState.CANCELLED ||
    state === GenerationState.FAILED ||
    state === GenerationState.TIMED_OUT
  );
}

export function createGenerationCreated(
  generationId: string,
  assistantMessageId: string,
): GenerationCreated {
  return { generationId, assistantMessageId };
}

export function createPersistentGenerationCreated(
  generationId: string,
  userMessageId: string,
  assistantMessageId: string,
): PersistentGenerationCreated {
  return { generationId, userMessageId, assistantMessageId };
}

export function createModelInfo(id: string, contextLength?: number): ModelInfo {
  return contextLength === undefined ? { id } : { id, contextLength };
}

export function createModelsResponse(models: readonly ModelInfo[]): ModelsResponse {
  return {
    models: models.map((model) => createModelInfo(model.id, model.contextLength)),
  };
}

/** Builds a snapshot field-by-field rather than exposing an internal record. */
export function createGenerationSnapshot(value: {
  generationId: string;
  assistantMessageId: string;
  model: string;
  state: GenerationState;
  content: string;
  reasoning: string;
}): GenerationSnapshot {
  return {
    generationId: value.generationId,
    assistantMessageId: value.assistantMessageId,
    model: value.model,
    state: value.state,
    content: value.content,
    reasoning: value.reasoning,
    terminalStatus: isTerminalGenerationState(value.state) ? value.state : null,
  };
}

export function createGenerationDelta(delta: string): GenerationDelta {
  return { delta };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isGenerationState(value: unknown): value is GenerationState {
  return typeof value === 'string' && (Object.values(GenerationState) as string[]).includes(value);
}

export function isModelInfo(value: unknown): value is ModelInfo {
  if (!isRecord(value) || !isNonEmptyString(value.id)) {
    return false;
  }
  const keys = Object.keys(value).sort();
  if (keys.join(',') === 'id') {
    return true;
  }
  return (
    keys.join(',') === 'contextLength,id' &&
    typeof value.contextLength === 'number' &&
    Number.isInteger(value.contextLength) &&
    value.contextLength > 0
  );
}

export function isModelsResponse(value: unknown): value is ModelsResponse {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['models']) &&
    Array.isArray(value.models) &&
    value.models.every(isModelInfo)
  );
}

export function isGenerationCreated(value: unknown): value is GenerationCreated {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['generationId', 'assistantMessageId']) &&
    isNonEmptyString(value.generationId) &&
    isNonEmptyString(value.assistantMessageId)
  );
}

export function isPersistentGenerationCreated(
  value: unknown,
): value is PersistentGenerationCreated {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['generationId', 'assistantMessageId', 'userMessageId']) &&
    isNonEmptyString(value.generationId) &&
    isNonEmptyString(value.assistantMessageId) &&
    isNonEmptyString(value.userMessageId)
  );
}

export function isGenerationSnapshot(value: unknown): value is GenerationSnapshot {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      'generationId',
      'assistantMessageId',
      'model',
      'state',
      'content',
      'reasoning',
      'terminalStatus',
    ]) ||
    !isNonEmptyString(value.generationId) ||
    !isNonEmptyString(value.assistantMessageId) ||
    !isNonEmptyString(value.model) ||
    !isGenerationState(value.state) ||
    typeof value.content !== 'string' ||
    typeof value.reasoning !== 'string'
  ) {
    return false;
  }
  if (isTerminalGenerationState(value.state)) {
    return value.terminalStatus === value.state;
  }
  return value.terminalStatus === null;
}

export function isGenerationDelta(value: unknown): value is GenerationDelta {
  return isRecord(value) && hasExactKeys(value, ['delta']) && typeof value.delta === 'string';
}
