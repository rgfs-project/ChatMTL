import { isCanonicalUuid, type ConversationBlockStatus } from '@shared/conversation';
import { isUnicodeScalarText, normalizeCanonicalModel } from '@shared/canonical-stream';
import {
  GenerationState,
  NO_WRITE_DISPOSITIONS,
  isTerminalGenerationState,
  type GenerationContentOrigin,
  type GenerationError,
  type GenerationState as GenerationStateValue,
  type NoWriteCause,
  type PersistenceConflict,
  type TerminalGenerationState,
} from '@shared/generation';

export type CheckpointToolStatus = ConversationBlockStatus | 'active';

/** The durable representation of an admitted invocation; body is partial/result text. */
export interface CheckpointToolRecord {
  id: string;
  assistantId: string;
  callId: string;
  name: string;
  arguments: string;
  status: CheckpointToolStatus;
  body: string;
}

export interface SafeErrorIntent {
  code: string;
}

export interface CanonicalDisposition {
  kind: 'canonical';
}

export interface NoWriteDisposition {
  kind: 'no-write';
  noWriteCause: NoWriteCause;
}

export type OutcomeDisposition = CanonicalDisposition | NoWriteDisposition;

export interface OutcomeIntent {
  winningState: TerminalGenerationState;
  rootError: SafeErrorIntent | null;
  disposition: OutcomeDisposition;
}

export interface RecoveryIntent {
  winningState: 'interrupted';
  rootError: SafeErrorIntent | null;
  disposition: CanonicalDisposition;
  tools: CheckpointToolRecord[];
}

export interface EventSkipRange {
  start: number;
  end: number;
}

/**
 * Checkpoint fields are deliberately explicit. Optional fields are present
 * only when their record class needs them; unknown keys are evidence conflicts.
 */
export interface GenerationCheckpoint {
  ownerId: string;
  conversationId: string;
  generationId: string;
  userMessageId: string;
  assistantMessageId: string;
  providerId: string;
  model: string;
  state: GenerationStateValue;
  pendingCommit?: TerminalGenerationState;
  request: unknown;
  serializedRequest: string;
  /** Mutable DTO projection; immutable WAL evidence remains in wal* fields. */
  content?: string;
  reasoning?: string;
  initialOutcome: 'accepted';
  canonicalPersisted: boolean;
  contentOrigin: GenerationContentOrigin;
  persistenceConflict: PersistenceConflict | null;
  noWriteCause?: NoWriteCause;
  terminalEventId?: number;
  terminalAt?: number;
  evictedAt?: number;
  evictionReason?: string;
  epoch: number;
  eventIdHighWater: number;
  eventSkipRanges: EventSkipRange[];
  walContentSnapshot: string;
  walReasoningSnapshot: string;
  walContentUtf8Bytes: number;
  walReasoningUtf8Bytes: number;
  walBytes: number;
  tools: CheckpointToolRecord[];
  outcome?: OutcomeIntent;
  recoveryIntent?: RecoveryIntent;
}

export class CheckpointValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointValidationError';
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function string(value: unknown, nonempty = true): value is string {
  return typeof value === 'string' && (!nonempty || value.length > 0);
}

function safeCode(value: unknown): value is string {
  return string(value) && !/[\u0000-\u001f\u007f]/.test(value);
}

function safeInt(value: unknown, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function errorIntent(value: unknown): value is SafeErrorIntent | null {
  return value === null || (record(value) && exact(value, ['code']) && safeCode(value.code));
}

function conflict(value: unknown): value is PersistenceConflict | null {
  return (
    value === null ||
    (record(value) &&
      exact(value, ['kind', 'safeCode']) &&
      typeof value.kind === 'string' &&
      [
        'parent_deleted',
        'malformed_parent',
        'group_conflict',
        'canonical_write_failed',
        'recovery_required',
      ].includes(value.kind) &&
      safeCode(value.safeCode))
  );
}

function disposition(value: unknown): value is OutcomeDisposition {
  if (!record(value)) return false;
  if (exact(value, ['kind']) && value.kind === 'canonical') return true;
  return (
    exact(value, ['kind', 'noWriteCause']) &&
    value.kind === 'no-write' &&
    typeof value.noWriteCause === 'string' &&
    [
      'parent_deleted',
      'malformed_parent',
      'group_conflict',
      'canonical_write_failed',
      'recovery_required',
    ].includes(value.noWriteCause)
  );
}

export function validateOutcomeIntent(value: unknown): asserts value is OutcomeIntent {
  if (
    !record(value) ||
    !exact(value, ['winningState', 'rootError', 'disposition']) ||
    !isTerminalGenerationState(value.winningState as GenerationStateValue) ||
    !errorIntent(value.rootError) ||
    !disposition(value.disposition)
  ) {
    throw new CheckpointValidationError('Invalid outcome intent');
  }
}

export function validateToolRecord(value: unknown): asserts value is CheckpointToolRecord {
  if (
    !record(value) ||
    !exact(value, ['id', 'assistantId', 'callId', 'name', 'arguments', 'status', 'body']) ||
    !isCanonicalUuid(value.id) ||
    !isCanonicalUuid(value.assistantId) ||
    !string(value.callId) ||
    !string(value.name) ||
    !string(value.arguments) ||
    !string(value.status) ||
    !['active', 'complete', 'cancelled', 'failed', 'timed_out', 'interrupted'].includes(
      value.status,
    ) ||
    !isUnicodeScalarText(value.body) ||
    normalizeCanonicalModel(value.body) !== value.body
  ) {
    throw new CheckpointValidationError('Invalid checkpoint tool record');
  }
}

export function validateRecoveryIntent(value: unknown): asserts value is RecoveryIntent {
  if (
    !record(value) ||
    !exact(value, ['winningState', 'rootError', 'disposition', 'tools']) ||
    value.winningState !== 'interrupted' ||
    !errorIntent(value.rootError) ||
    !record(value.disposition) ||
    !exact(value.disposition, ['kind']) ||
    value.disposition.kind !== 'canonical' ||
    !Array.isArray(value.tools)
  ) {
    throw new CheckpointValidationError('Invalid recovery intent');
  }
  value.tools.forEach(validateToolRecord);
}

const CORE_KEYS = [
  'ownerId',
  'conversationId',
  'generationId',
  'userMessageId',
  'assistantMessageId',
  'providerId',
  'model',
  'state',
  'request',
  'serializedRequest',
  'initialOutcome',
  'canonicalPersisted',
  'contentOrigin',
  'persistenceConflict',
  'epoch',
  'eventIdHighWater',
  'eventSkipRanges',
  'walContentSnapshot',
  'walReasoningSnapshot',
  'walContentUtf8Bytes',
  'walReasoningUtf8Bytes',
  'walBytes',
  'tools',
] as const;
const OPTIONAL_KEYS = [
  'pendingCommit',
  'content',
  'reasoning',
  'noWriteCause',
  'terminalEventId',
  'terminalAt',
  'evictedAt',
  'evictionReason',
  'outcome',
  'recoveryIntent',
] as const;

function jsonSafe(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || value === null) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.every((entry) => jsonSafe(entry, seen));
  return Object.values(value).every((entry) => jsonSafe(entry, seen));
}

export function validateCheckpoint(value: unknown): asserts value is GenerationCheckpoint {
  if (!record(value)) throw new CheckpointValidationError('Checkpoint must be an object');
  const keys = Object.keys(value);
  if (
    !CORE_KEYS.every((key) => Object.prototype.hasOwnProperty.call(value, key)) ||
    keys.some(
      (key) =>
        !(CORE_KEYS as readonly string[]).includes(key) &&
        !(OPTIONAL_KEYS as readonly string[]).includes(key),
    )
  ) {
    throw new CheckpointValidationError('Checkpoint keys are missing or unknown');
  }
  for (const key of [
    'ownerId',
    'conversationId',
    'generationId',
    'userMessageId',
    'assistantMessageId',
  ] as const) {
    if (!isCanonicalUuid(value[key])) throw new CheckpointValidationError(`Invalid ${key}`);
  }
  if (
    !string(value.providerId) ||
    !string(value.model) ||
    !string(value.serializedRequest, false)
  ) {
    throw new CheckpointValidationError('Invalid checkpoint provider/model/request');
  }
  for (const key of ['content', 'reasoning'] as const) {
    if (
      value[key] !== undefined &&
      (!isUnicodeScalarText(value[key]) ||
        normalizeCanonicalModel(value[key] as string) !== value[key])
    ) {
      throw new CheckpointValidationError(`Invalid ${key} projection`);
    }
  }
  if (!jsonSafe(value.request))
    throw new CheckpointValidationError('Checkpoint request is not JSON-safe');
  if (value.initialOutcome !== 'accepted')
    throw new CheckpointValidationError('Invalid initial outcome');
  if (!Object.values(GenerationState).includes(value.state as GenerationStateValue)) {
    throw new CheckpointValidationError('Invalid generation state');
  }
  if (
    value.pendingCommit !== undefined &&
    !isTerminalGenerationState(value.pendingCommit as GenerationStateValue)
  ) {
    throw new CheckpointValidationError('Invalid pending commit');
  }
  if (typeof value.canonicalPersisted !== 'boolean' || !conflict(value.persistenceConflict)) {
    throw new CheckpointValidationError('Invalid checkpoint disposition');
  }
  if (!['live', 'canonical', 'unpersisted'].includes(value.contentOrigin as string)) {
    throw new CheckpointValidationError('Invalid content origin');
  }
  if (
    value.canonicalPersisted
      ? value.contentOrigin !== 'canonical' || value.persistenceConflict !== null
      : value.contentOrigin === 'canonical'
  ) {
    throw new CheckpointValidationError('Checkpoint canonical metadata mismatch');
  }
  const terminalRecord = isTerminalGenerationState(value.state as GenerationStateValue);
  if (terminalRecord && value.contentOrigin === 'live') {
    throw new CheckpointValidationError('Live terminal evidence is invalid');
  }
  // A nonterminal disposition update may precede its terminal conflict
  // checkpoint. Record-class validation below tightens these transitional
  // states; terminal records always require the complete mapping.
  if (terminalRecord && value.contentOrigin === 'live' && value.persistenceConflict !== null) {
    throw new CheckpointValidationError('Live checkpoint cannot have a conflict');
  }
  if (
    terminalRecord &&
    value.contentOrigin === 'unpersisted' &&
    value.persistenceConflict === null
  ) {
    throw new CheckpointValidationError('Unpersisted checkpoint requires conflict');
  }
  for (const key of ['terminalAt', 'evictedAt'] as const) {
    if (value[key] !== undefined && !safeInt(value[key])) {
      throw new CheckpointValidationError(`${key} must be non-negative safe-integer milliseconds`);
    }
  }
  if (value.terminalEventId !== undefined && !safeInt(value.terminalEventId, 1)) {
    throw new CheckpointValidationError('Terminal event id must be positive');
  }
  if (value.evictionReason !== undefined && !string(value.evictionReason)) {
    throw new CheckpointValidationError('Invalid eviction reason');
  }
  if (!safeInt(value.epoch) || !safeInt(value.eventIdHighWater)) {
    throw new CheckpointValidationError('Invalid checkpoint epoch/high-water');
  }
  if (!Array.isArray(value.eventSkipRanges))
    throw new CheckpointValidationError('Invalid skip ranges');
  let previousEnd = 0;
  for (const range of value.eventSkipRanges) {
    if (
      !record(range) ||
      !exact(range, ['start', 'end']) ||
      !safeInt(range.start, 1) ||
      !safeInt(range.end, 1) ||
      range.start > range.end ||
      range.start <= previousEnd
    ) {
      throw new CheckpointValidationError('Invalid event skip range');
    }
    previousEnd = range.end;
  }
  for (const key of ['walContentSnapshot', 'walReasoningSnapshot'] as const) {
    if (!isUnicodeScalarText(value[key]) || normalizeCanonicalModel(value[key]) !== value[key]) {
      throw new CheckpointValidationError(`Invalid ${key}`);
    }
  }
  for (const key of ['walContentUtf8Bytes', 'walReasoningUtf8Bytes', 'walBytes'] as const) {
    if (!safeInt(value[key])) throw new CheckpointValidationError(`Invalid ${key}`);
  }
  if (
    Buffer.byteLength(value.walContentSnapshot as string) !== value.walContentUtf8Bytes ||
    Buffer.byteLength(value.walReasoningSnapshot as string) !== value.walReasoningUtf8Bytes
  ) {
    throw new CheckpointValidationError('WAL snapshot byte length mismatch');
  }
  if (!Array.isArray(value.tools)) throw new CheckpointValidationError('Invalid checkpoint tools');
  value.tools.forEach(validateToolRecord);
  if (value.outcome !== undefined && value.recoveryIntent !== undefined) {
    throw new CheckpointValidationError('Outcome and recoveryIntent are mutually exclusive');
  }
  if (value.outcome !== undefined) validateOutcomeIntent(value.outcome);
  if (value.recoveryIntent !== undefined) validateRecoveryIntent(value.recoveryIntent);
  const noWrite =
    value.outcome?.disposition.kind === 'no-write'
      ? value.outcome.disposition.noWriteCause
      : undefined;
  if (
    value.noWriteCause !== undefined &&
    value.noWriteCause !== noWrite &&
    !(terminalRecord && noWrite === undefined && value.contentOrigin === 'unpersisted')
  ) {
    throw new CheckpointValidationError('Top-level noWriteCause does not match outcome');
  }
  if (terminalRecord && noWrite !== undefined && value.noWriteCause !== noWrite) {
    throw new CheckpointValidationError('Terminal no-write outcome requires matching noWriteCause');
  }
  if (value.persistenceConflict !== null) {
    const cause = value.noWriteCause ?? noWrite;
    if (cause === undefined || value.persistenceConflict.kind !== cause) {
      throw new CheckpointValidationError('Conflict kind does not match noWriteCause');
    }
    if (terminalRecord && value.noWriteCause !== cause) {
      throw new CheckpointValidationError('Terminal conflict lacks top-level noWriteCause');
    }
  }
}

export type CheckpointRecordClass =
  | 'initial'
  | 'live-nonterminal'
  | 'live-commit-pending'
  | 'live-terminal'
  | 'recovery'
  | 'recovered-terminal';

function validateTerminalNoWriteRecord(value: GenerationCheckpoint, cause: NoWriteCause): void {
  const mapping = NO_WRITE_DISPOSITIONS[cause];
  if (
    value.state !== mapping.state ||
    value.canonicalPersisted ||
    value.contentOrigin !== 'unpersisted' ||
    value.noWriteCause !== cause ||
    value.persistenceConflict === null ||
    value.persistenceConflict.kind !== cause ||
    value.persistenceConflict.safeCode !== mapping.code ||
    (value.content !== undefined && value.content !== '') ||
    (value.reasoning !== undefined && value.reasoning !== '')
  ) {
    throw new CheckpointValidationError('Terminal no-write record mapping/content mismatch');
  }
}

/** Validate the additional rules belonging to a specific persistence class. */
export function validateCheckpointRecordClass(
  input: unknown,
  recordClass: CheckpointRecordClass,
): asserts input is GenerationCheckpoint {
  validateCheckpoint(input);
  const value = input;
  const terminal = isTerminalGenerationState(value.state);
  if (recordClass === 'initial') {
    if (
      value.state !== GenerationState.PENDING ||
      value.outcome !== undefined ||
      value.recoveryIntent !== undefined ||
      value.terminalEventId !== undefined ||
      value.canonicalPersisted ||
      value.contentOrigin !== 'live' ||
      value.persistenceConflict !== null
    ) {
      throw new CheckpointValidationError('Invalid initial accepted checkpoint class');
    }
    return;
  }
  if (recordClass === 'live-nonterminal' || recordClass === 'live-commit-pending') {
    if (terminal || value.terminalEventId !== undefined) {
      throw new CheckpointValidationError('Live nonterminal checkpoint has terminal metadata');
    }
    if (recordClass === 'live-commit-pending' || value.state === GenerationState.COMMIT_PENDING) {
      if (value.outcome?.winningState === GenerationState.INTERRUPTED) {
        throw new CheckpointValidationError('Live commitPending cannot win interrupted');
      }
      if (
        value.state !== GenerationState.COMMIT_PENDING ||
        value.outcome === undefined ||
        value.recoveryIntent !== undefined ||
        value.canonicalPersisted
      ) {
        throw new CheckpointValidationError('Invalid live commitPending checkpoint class');
      }
    } else if (value.outcome !== undefined || value.recoveryIntent !== undefined) {
      throw new CheckpointValidationError('Live pending/streaming checkpoint has outcome intent');
    }
    return;
  }
  if (recordClass === 'live-terminal' || recordClass === 'recovered-terminal') {
    if (
      !terminal ||
      value.terminalEventId === undefined ||
      value.terminalAt === undefined ||
      value.eventIdHighWater < value.terminalEventId ||
      (value.outcome === undefined && value.recoveryIntent === undefined && value.noWriteCause === undefined)
    ) {
      throw new CheckpointValidationError('Terminal checkpoint lacks required durable metadata');
    }
    if (recordClass === 'live-terminal') {
      if (
        value.outcome === undefined ||
        value.recoveryIntent !== undefined ||
        value.outcome.winningState === GenerationState.INTERRUPTED
      ) {
        throw new CheckpointValidationError('Interrupted is recovery-only');
      }
    }
  } else if (recordClass === 'recovery') {
    if (
      value.state === GenerationState.COMMIT_PENDING &&
      value.outcome?.winningState === GenerationState.INTERRUPTED
    ) {
      throw new CheckpointValidationError('Live commitPending cannot win interrupted');
    }
  }
  const cause =
    value.noWriteCause ??
    (value.outcome?.disposition.kind === 'no-write'
      ? value.outcome.disposition.noWriteCause
      : undefined);
  if (terminal && cause !== undefined) validateTerminalNoWriteRecord(value, cause);
  if (terminal && cause === undefined) {
    if (
      !value.canonicalPersisted ||
      value.contentOrigin !== 'canonical' ||
      value.persistenceConflict !== null
    ) {
      throw new CheckpointValidationError('Canonical terminal disposition mismatch');
    }
  }
}

export function serializeCheckpoint(value: GenerationCheckpoint): string {
  validateCheckpoint(value);
  return `${JSON.stringify(value)}\n`;
}

export function parseCheckpoint(text: string): GenerationCheckpoint {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new CheckpointValidationError('Checkpoint is not valid JSON');
  }
  validateCheckpoint(value);
  return value;
}

export function canonicalOutcome(
  winningState: TerminalGenerationState,
  rootError: GenerationError | null,
): OutcomeIntent {
  return { winningState, rootError, disposition: { kind: 'canonical' } };
}

export function noWriteOutcome(
  winningState: TerminalGenerationState,
  rootError: GenerationError | null,
  noWriteCause: NoWriteCause,
): OutcomeIntent {
  return { winningState, rootError, disposition: { kind: 'no-write', noWriteCause } };
}
