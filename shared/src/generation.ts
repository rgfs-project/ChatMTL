import { ErrorCode } from './errors';

/**
 * Phase 2–5 generation, provider, and model DTOs.
 *
 * These types are deliberately explicit: provider records, request messages,
 * credentials, and upstream response bodies are never spread into a response.
 * The browser only receives the small DTOs below.
 */

export const GenerationState = {
  PENDING: 'pending',
  STREAMING: 'streaming',
  COMMIT_PENDING: 'commitPending',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  TIMED_OUT: 'timed_out',
  /** Assigned only by the explicit crash-recovery mapping. */
  INTERRUPTED: 'interrupted',
} as const;

export type GenerationState = (typeof GenerationState)[keyof typeof GenerationState];
export type TerminalGenerationState =
  | typeof GenerationState.COMPLETED
  | typeof GenerationState.CANCELLED
  | typeof GenerationState.FAILED
  | typeof GenerationState.TIMED_OUT
  | typeof GenerationState.INTERRUPTED;
export type LiveGenerationState =
  | typeof GenerationState.PENDING
  | typeof GenerationState.STREAMING
  | typeof GenerationState.COMMIT_PENDING;
export type GenerationContentOrigin = 'live' | 'canonical' | 'unpersisted';
export type NoWriteCause =
  | 'parent_deleted'
  | 'malformed_parent'
  | 'group_conflict'
  | 'canonical_write_failed'
  | 'recovery_required';

export interface PersistenceConflict {
  kind: NoWriteCause;
  safeCode: string;
}

export type GenerationRole = 'system' | 'user' | 'assistant';

export interface GenerationMessage {
  role: GenerationRole;
  content: string;
}

export interface ModelInfo {
  id: string;
  /** Effective context length only when verified by the Phase 5 contract. */
  contextLength?: number;
}

export interface ModelsResponse {
  models: ModelInfo[];
}

export interface ProviderCapabilities {
  vision: boolean;
  reasoning: boolean;
  tools: boolean;
  requestTokenCount: boolean;
}

export type CapabilitySource =
  'config' | 'discovery' | 'default' | 'verified-exact-body' | 'fallback';

export interface ProviderCapabilitySources {
  vision: CapabilitySource;
  reasoning: CapabilitySource;
  tools: CapabilitySource;
  requestTokenCount: CapabilitySource;
  contextTokens: CapabilitySource;
}

export type ProviderStatus = 'ready' | 'stale' | 'unavailable' | 'disabled';

export interface ProviderInfo {
  id: string;
  name: string;
  status: ProviderStatus;
  capabilities: ProviderCapabilities;
  capabilitySources: ProviderCapabilitySources;
}

export interface ProvidersResponse {
  providers: ProviderInfo[];
}

export interface ProviderModelGroup {
  providerId: string;
  providerName: string;
  status: ProviderStatus;
  stale: boolean;
  models: ModelInfo[];
}

/** Phase 5 grouped discovery DTO; the Phase 2 flat DTO remains supported. */
export interface ProviderModelsResponse {
  providers: ProviderModelGroup[];
}

export interface GenerationCreated {
  generationId: string;
  assistantMessageId: string;
}

/** Phase 3 adds the durable user id to the acceptance response. */
export interface PersistentGenerationCreated extends GenerationCreated {
  userMessageId: string;
}

export interface GenerationError {
  code: string;
}

export interface GenerationSnapshot {
  generationId: string;
  assistantMessageId: string;
  model: string;
  state: GenerationState;
  content: string;
  reasoning: string;
  /** Null while pending/streaming/commitPending; otherwise the one terminal state. */
  terminalStatus: TerminalGenerationState | null;
  /** Additive Phase 5/6 fields; legacy Phase 2/3 snapshots omit them. */
  providerId?: string;
  error?: GenerationError | null;
  coveredEventId?: number;
  canonicalPersisted?: boolean;
  contentOrigin?: GenerationContentOrigin;
  persistenceConflict?: PersistenceConflict | null;
}

/** Status/metadata-only terminal marker. Content is owned by snapshot/resync/deltas. */
export interface GenerationTerminalEvent {
  generationId: string;
  assistantMessageId: string;
  model: string;
  state: TerminalGenerationState;
  terminalStatus: TerminalGenerationState;
  coveredEventId: number;
  canonicalPersisted: boolean;
  contentOrigin: Exclude<GenerationContentOrigin, 'live'>;
  persistenceConflict: PersistenceConflict | null;
  error: GenerationError | null;
}

export interface GenerationDelta {
  delta: string;
}

export type GenerationEventName = 'snapshot' | 'resync' | 'content' | 'reasoning' | 'terminal';

export interface GenerationSseEvent {
  /** Control envelopes use coveredEventId (including zero); real events are >= 1. */
  id: number;
  event: GenerationEventName;
  data: GenerationSnapshot | GenerationTerminalEvent | GenerationDelta;
}

export function isTerminalGenerationState(
  state: GenerationState,
): state is TerminalGenerationState {
  return (
    state === GenerationState.COMPLETED ||
    state === GenerationState.CANCELLED ||
    state === GenerationState.FAILED ||
    state === GenerationState.TIMED_OUT ||
    state === GenerationState.INTERRUPTED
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

export function createProvidersResponse(providers: readonly ProviderInfo[]): ProvidersResponse {
  return {
    providers: providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      status: provider.status,
      capabilities: {
        vision: provider.capabilities.vision,
        reasoning: provider.capabilities.reasoning,
        tools: provider.capabilities.tools,
        requestTokenCount: provider.capabilities.requestTokenCount,
      },
      capabilitySources: {
        vision: provider.capabilitySources.vision,
        reasoning: provider.capabilitySources.reasoning,
        tools: provider.capabilitySources.tools,
        requestTokenCount: provider.capabilitySources.requestTokenCount,
        contextTokens: provider.capabilitySources.contextTokens,
      },
    })),
  };
}

export function createProviderModelsResponse(
  groups: readonly ProviderModelGroup[],
): ProviderModelsResponse {
  return {
    providers: groups.map((group) => ({
      providerId: group.providerId,
      providerName: group.providerName,
      status: group.status,
      stale: group.stale,
      models: group.models.map((model) => createModelInfo(model.id, model.contextLength)),
    })),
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
  providerId?: string;
  error?: GenerationError | null;
  coveredEventId?: number;
  canonicalPersisted?: boolean;
  contentOrigin?: GenerationContentOrigin;
  persistenceConflict?: PersistenceConflict | null;
}): GenerationSnapshot {
  return {
    generationId: value.generationId,
    assistantMessageId: value.assistantMessageId,
    model: value.model,
    state: value.state,
    content: value.content,
    reasoning: value.reasoning,
    terminalStatus: isTerminalGenerationState(value.state) ? value.state : null,
    ...(value.providerId !== undefined ? { providerId: value.providerId } : {}),
    ...(value.error !== undefined ? { error: value.error } : {}),
    ...(value.coveredEventId !== undefined ? { coveredEventId: value.coveredEventId } : {}),
    ...(value.canonicalPersisted !== undefined
      ? { canonicalPersisted: value.canonicalPersisted }
      : {}),
    ...(value.contentOrigin !== undefined ? { contentOrigin: value.contentOrigin } : {}),
    ...(value.persistenceConflict !== undefined
      ? { persistenceConflict: value.persistenceConflict }
      : {}),
  };
}

/** Build the separate Phase 6 terminal DTO field-by-field. */
export function createGenerationTerminalEvent(value: {
  generationId: string;
  assistantMessageId: string;
  model: string;
  state: TerminalGenerationState;
  coveredEventId: number;
  canonicalPersisted: boolean;
  contentOrigin: Exclude<GenerationContentOrigin, 'live'>;
  persistenceConflict: PersistenceConflict | null;
  error: GenerationError | null;
}): GenerationTerminalEvent {
  return {
    generationId: value.generationId,
    assistantMessageId: value.assistantMessageId,
    model: value.model,
    state: value.state,
    terminalStatus: value.state,
    coveredEventId: value.coveredEventId,
    canonicalPersisted: value.canonicalPersisted,
    contentOrigin: value.contentOrigin,
    persistenceConflict: value.persistenceConflict,
    error: value.error,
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

export function isGenerationState(value: unknown): value is GenerationState {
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

function isProviderStatus(value: unknown): value is ProviderStatus {
  return value === 'ready' || value === 'stale' || value === 'unavailable' || value === 'disabled';
}

function isCapabilitySource(value: unknown): value is CapabilitySource {
  return (
    value === 'config' ||
    value === 'discovery' ||
    value === 'default' ||
    value === 'verified-exact-body' ||
    value === 'fallback'
  );
}

function isProviderCapabilities(value: unknown): value is ProviderCapabilities {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['vision', 'reasoning', 'tools', 'requestTokenCount']) &&
    typeof value.vision === 'boolean' &&
    typeof value.reasoning === 'boolean' &&
    typeof value.tools === 'boolean' &&
    typeof value.requestTokenCount === 'boolean'
  );
}

function isCapabilitySources(value: unknown): value is ProviderCapabilitySources {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['vision', 'reasoning', 'tools', 'requestTokenCount', 'contextTokens']) &&
    isCapabilitySource(value.vision) &&
    isCapabilitySource(value.reasoning) &&
    isCapabilitySource(value.tools) &&
    isCapabilitySource(value.requestTokenCount) &&
    isCapabilitySource(value.contextTokens)
  );
}

function isProviderInfo(value: unknown): value is ProviderInfo {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['id', 'name', 'status', 'capabilities', 'capabilitySources']) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.name) &&
    isProviderStatus(value.status) &&
    isProviderCapabilities(value.capabilities) &&
    isCapabilitySources(value.capabilitySources)
  );
}

export function isProvidersResponse(value: unknown): value is ProvidersResponse {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['providers']) &&
    Array.isArray(value.providers) &&
    value.providers.every(isProviderInfo)
  );
}

function isProviderModelGroup(value: unknown): value is ProviderModelGroup {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['providerId', 'providerName', 'status', 'stale', 'models']) &&
    isNonEmptyString(value.providerId) &&
    isNonEmptyString(value.providerName) &&
    isProviderStatus(value.status) &&
    typeof value.stale === 'boolean' &&
    Array.isArray(value.models) &&
    value.models.every(isModelInfo)
  );
}

export function isProviderModelsResponse(value: unknown): value is ProviderModelsResponse {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['providers']) &&
    Array.isArray(value.providers) &&
    value.providers.every(isProviderModelGroup)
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
  if (!isRecord(value)) return false;
  const required = [
    'generationId',
    'assistantMessageId',
    'model',
    'state',
    'content',
    'reasoning',
    'terminalStatus',
  ];
  const optional = ['providerId', 'error'];
  const keys = Object.keys(value);
  if (
    !required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) ||
    keys.some((key) => !required.includes(key) && !optional.includes(key)) ||
    !isNonEmptyString(value.generationId) ||
    !isNonEmptyString(value.assistantMessageId) ||
    !isNonEmptyString(value.model) ||
    !isGenerationState(value.state) ||
    typeof value.content !== 'string' ||
    typeof value.reasoning !== 'string'
  ) {
    return false;
  }
  if (value.providerId !== undefined && !isNonEmptyString(value.providerId)) return false;
  if (value.error !== undefined && value.error !== null) {
    if (
      !isRecord(value.error) ||
      !hasExactKeys(value.error, ['code']) ||
      typeof value.error.code !== 'string' ||
      !(Object.values(ErrorCode) as string[]).includes(value.error.code)
    ) {
      return false;
    }
  }
  if (isTerminalGenerationState(value.state)) {
    return value.terminalStatus === value.state;
  }
  return value.terminalStatus === null;
}

export function isGenerationDelta(value: unknown): value is GenerationDelta {
  return isRecord(value) && hasExactKeys(value, ['delta']) && typeof value.delta === 'string';
}

function isSafeError(value: unknown): value is GenerationError {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['code']) &&
    isNonEmptyString(value.code) &&
    !/[\u0000-\u001f\u007f]/.test(value.code)
  );
}

export function isPersistenceConflict(value: unknown): value is PersistenceConflict {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['kind', 'safeCode']) &&
    typeof value.kind === 'string' &&
    [
      'parent_deleted',
      'malformed_parent',
      'group_conflict',
      'canonical_write_failed',
      'recovery_required',
    ].includes(value.kind) &&
    isNonEmptyString(value.safeCode) &&
    !/[\u0000-\u001f\u007f]/.test(value.safeCode)
  );
}

export const NO_WRITE_DISPOSITIONS = {
  parent_deleted: { state: 'cancelled', code: 'CONFLICT' },
  malformed_parent: { state: 'failed', code: 'CONVERSATION_MALFORMED' },
  group_conflict: { state: 'failed', code: 'CONFLICT' },
  canonical_write_failed: { state: 'failed', code: 'INTERNAL' },
  recovery_required: { state: 'failed', code: 'CONFLICT' },
} as const;

function validCoveredEventId(value: unknown, terminal = false): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && (terminal ? value >= 1 : value >= 0)
  );
}

function validVariant(value: Record<string, unknown>, terminal: boolean): boolean {
  if (!validCoveredEventId(value.coveredEventId, terminal)) return false;
  if (typeof value.canonicalPersisted !== 'boolean') return false;
  if (value.contentOrigin === 'live') {
    return (
      !terminal &&
      value.canonicalPersisted === false &&
      value.persistenceConflict === null &&
      value.error === null &&
      !isTerminalGenerationState(value.state as GenerationState)
    );
  }
  if (value.contentOrigin === 'canonical') {
    return (
      value.canonicalPersisted === true &&
      value.persistenceConflict === null &&
      (value.error === null || isSafeError(value.error))
    );
  }
  if (value.contentOrigin === 'unpersisted') {
    if (
      value.canonicalPersisted !== false ||
      !isPersistenceConflict(value.persistenceConflict) ||
      !isSafeError(value.error) ||
      value.content !== '' ||
      value.reasoning !== '' ||
      !isTerminalGenerationState(value.state as GenerationState)
    ) {
      return false;
    }
    const expected = NO_WRITE_DISPOSITIONS[value.persistenceConflict.kind];
    return (
      expected !== undefined &&
      value.state === expected.state &&
      value.error.code === expected.code &&
      value.persistenceConflict.safeCode === expected.code
    );
  }
  return false;
}

/**
 * Strict Phase 6 snapshot/resync validator. The older isGenerationSnapshot
 * guard remains for Phase 2–5 compatibility adapters; production routes use
 * this guard and the explicit Phase 6 builders.
 */
export function isPhase6GenerationSnapshot(value: unknown): value is GenerationSnapshot {
  if (!isRecord(value)) return false;
  const required = [
    'generationId',
    'assistantMessageId',
    'model',
    'state',
    'content',
    'reasoning',
    'terminalStatus',
    'coveredEventId',
    'canonicalPersisted',
    'contentOrigin',
    'persistenceConflict',
    'error',
  ];
  const keys = Object.keys(value);
  if (
    !required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) ||
    keys.some((key) => !required.includes(key) && key !== 'providerId') ||
    !isNonEmptyString(value.generationId) ||
    !isNonEmptyString(value.assistantMessageId) ||
    !isNonEmptyString(value.model) ||
    !isGenerationState(value.state) ||
    typeof value.content !== 'string' ||
    typeof value.reasoning !== 'string' ||
    (value.providerId !== undefined && !isNonEmptyString(value.providerId)) ||
    !validVariant(value, false)
  ) {
    return false;
  }
  return isTerminalGenerationState(value.state)
    ? value.terminalStatus === value.state
    : value.terminalStatus === null;
}

export function isGenerationTerminalEvent(value: unknown): value is GenerationTerminalEvent {
  if (!isRecord(value)) return false;
  const required = [
    'generationId',
    'assistantMessageId',
    'model',
    'state',
    'terminalStatus',
    'coveredEventId',
    'canonicalPersisted',
    'contentOrigin',
    'persistenceConflict',
    'error',
  ];
  if (
    !hasExactKeys(value, required) ||
    !isNonEmptyString(value.generationId) ||
    !isNonEmptyString(value.assistantMessageId) ||
    !isNonEmptyString(value.model) ||
    !isTerminalGenerationState(value.state as GenerationState) ||
    value.terminalStatus !== value.state ||
    !validVariant(value, true)
  ) {
    return false;
  }
  return true;
}

/** Alias used by consumers that name the DTO after its SSE event type. */
export const isPhase6GenerationTerminalEvent = isGenerationTerminalEvent;
