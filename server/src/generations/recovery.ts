import type { AssistantBlock, Conversation, ReasoningBlock, ToolBlock } from '@shared/conversation';
import {
  GenerationState,
  isTerminalGenerationState,
  NO_WRITE_DISPOSITIONS,
  type GenerationError,
  type NoWriteCause,
  type TerminalGenerationState,
} from '@shared/generation';

import {
  validateCheckpoint,
  validateOutcomeIntent,
  validateRecoveryIntent,
  CheckpointValidationError,
  type GenerationCheckpoint,
  type OutcomeIntent,
  type RecoveryIntent,
  type NoWriteDisposition,
  type CheckpointToolRecord,
} from './checkpoint';
import type { WalReadResult } from './durable-store';
import { WalValidationError } from './wal';

export type ParentStatus = 'valid' | 'missing' | 'deleted' | 'malformed' | 'io';
export type GroupStatus = 'absent' | 'complete' | 'partial' | 'mismatch';

export interface CanonicalGroupEvidence {
  status: GroupStatus;
  assistant?: AssistantBlock;
  reasoning?: ReasoningBlock;
  tools?: ToolBlock[];
}

export interface ParentEvidence {
  status: ParentStatus;
  conversation?: Conversation;
  group: CanonicalGroupEvidence;
}

export interface RecoveryRecordEvidence {
  checkpoint: GenerationCheckpoint;
  wal: WalReadResult;
  parent: ParentEvidence;
  /** True when the WAL is not required for an already validated sweep class. */
  walCorrupt?: boolean;
}

export type RecoveryClass = 1 | 2 | 3 | 4 | 5;

export interface RecoveryPlan {
  generationId: string;
  class: RecoveryClass;
  reason: string;
  sweep: boolean;
  append: boolean;
  outcome: OutcomeIntent | RecoveryIntent;
  tools: CheckpointToolRecord[];
  content: string;
  reasoning: string;
  terminalState: TerminalGenerationState;
  rootError: GenerationError | null;
  noWriteCause?: NoWriteCause;
  assignTerminalAt: boolean;
  allocateTerminalId: boolean;
  highWater: number;
}

export class RecoveryEvidenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecoveryEvidenceError';
  }
}

function fail(message: string): never {
  throw new RecoveryEvidenceError(message);
}

function terminalState(value: GenerationCheckpoint['state']): value is TerminalGenerationState {
  return isTerminalGenerationState(value);
}

function mappedNoWrite(cause: NoWriteCause): {
  state: TerminalGenerationState;
  error: GenerationError;
} {
  const mapping = NO_WRITE_DISPOSITIONS[cause];
  return { state: mapping.state, error: { code: mapping.code } };
}

function intentOf(checkpoint: GenerationCheckpoint): OutcomeIntent | RecoveryIntent | null {
  if (checkpoint.outcome !== undefined) {
    validateOutcomeIntent(checkpoint.outcome);
    return checkpoint.outcome;
  }
  if (checkpoint.recoveryIntent !== undefined) {
    validateRecoveryIntent(checkpoint.recoveryIntent);
    return checkpoint.recoveryIntent;
  }
  return null;
}

type NoWriteOutcomeIntent = OutcomeIntent & { disposition: NoWriteDisposition };

function isNoWrite(intent: OutcomeIntent | RecoveryIntent | null): intent is NoWriteOutcomeIntent {
  return intent !== null && 'disposition' in intent && intent.disposition.kind === 'no-write';
}

function intentCause(intent: OutcomeIntent | RecoveryIntent | null): NoWriteCause | null {
  return isNoWrite(intent) ? intent.disposition.noWriteCause : null;
}

function isRecoveryIntent(intent: OutcomeIntent | RecoveryIntent | null): intent is RecoveryIntent {
  return intent !== null && 'tools' in intent;
}

function rootError(intent: OutcomeIntent | RecoveryIntent | null): GenerationError | null {
  return intent?.rootError ?? null;
}

function highWater(checkpoint: GenerationCheckpoint, wal: WalReadResult): number {
  return wal.records.reduce(
    (maximum, record) => Math.max(maximum, record.eventId),
    Math.max(checkpoint.eventIdHighWater, checkpoint.terminalEventId ?? 0),
  );
}

function validateNoWriteCheckpoint(
  checkpoint: GenerationCheckpoint,
  cause: NoWriteCause,
  intent: OutcomeIntent | null,
): void {
  const mapping = mappedNoWrite(cause);
  if (checkpoint.noWriteCause !== cause) fail('No-write cause metadata mismatch');
  if (checkpoint.canonicalPersisted || checkpoint.contentOrigin !== 'unpersisted') {
    fail('No-write checkpoint has canonical/live disposition');
  }
  if (checkpoint.persistenceConflict === null) fail('No-write checkpoint lacks conflict');
  if (
    checkpoint.persistenceConflict.kind !== cause ||
    checkpoint.persistenceConflict.safeCode !== mapping.error.code
  ) {
    fail('No-write conflict mapping mismatch');
  }
  if (intent !== null) {
    if (intent.winningState !== mapping.state) fail('No-write winning state mismatch');
    const intentCauseValue = intentCause(intent);
    if (intentCauseValue !== cause) fail('No-write intent cause mismatch');
  }
  if (terminalState(checkpoint.state) && checkpoint.state !== mapping.state) {
    fail('No-write terminal state mismatch');
  }
}

function frozenTools(
  checkpoint: GenerationCheckpoint,
  intent: RecoveryIntent | null,
): CheckpointToolRecord[] {
  const source = intent?.tools ?? checkpoint.tools;
  if (intent !== null && JSON.stringify(source) !== JSON.stringify(checkpoint.tools)) {
    // A recovery intent freezes the complete admitted set. Checkpoint tools may
    // subsequently be mutable only before that intent; after it they must match.
    if (checkpoint.recoveryIntent !== undefined) fail('Frozen recovery tool evidence mismatch');
  }
  return source.map((tool) => ({
    ...tool,
    status: tool.status === 'active' ? 'interrupted' : tool.status,
  }));
}

/**
 * Pure first-match classifier. It throws on class-0/evidence conflicts and
 * returns no plans for the batch if any record is invalid (pass 1 semantics).
 */
export function classifyRecovery(
  evidence: RecoveryRecordEvidence,
  options: { startupNow: number; retentionMs: number },
): RecoveryPlan {
  const { checkpoint, wal, parent } = evidence;
  validateCheckpoint(checkpoint);
  if (!Number.isSafeInteger(options.startupNow) || options.startupNow < 0) {
    fail('Invalid startup clock');
  }
  if (!Number.isSafeInteger(options.retentionMs) || options.retentionMs < 0) {
    fail('Invalid retention');
  }
  const intent = intentOf(checkpoint);
  const completeGroup = parent.group.status === 'complete';
  const conflictGroup = parent.group.status === 'partial' || parent.group.status === 'mismatch';
  const malformedParent = parent.status === 'malformed';
  const deletedParent = parent.status === 'missing' || parent.status === 'deleted';
  const initialTerminal = terminalState(checkpoint.state);
  const expired =
    initialTerminal &&
    checkpoint.terminalAt !== undefined &&
    options.startupNow >= checkpoint.terminalAt + options.retentionMs;
  const sweep = checkpoint.evictedAt !== undefined || deletedParent || expired;
  const water = highWater(checkpoint, wal);

  // Class 0: contradictions are detected before any class-1 sweep.
  if (checkpoint.canonicalPersisted && !completeGroup && !sweep) {
    fail('canonicalPersisted:true without a complete canonical group');
  }
  if (initialTerminal && checkpoint.contentOrigin === 'live') fail('Live terminal evidence');
  if (isNoWrite(intent) && completeGroup) fail('No-write intent with a complete group');
  if (completeGroup && intent === null) fail('Complete group lacks durable outcome evidence');
  if (checkpoint.outcome !== undefined && checkpoint.recoveryIntent !== undefined) {
    fail('Multiple durable intents');
  }
  if (checkpoint.terminalEventId !== undefined && checkpoint.terminalEventId > water) {
    fail('Terminal id exceeds reconstructed high-water');
  }

  // Class 1: deleted/evicted/expired records are disposable, but only after
  // the caller's read-only schema/parent validation has succeeded.
  if (sweep) {
    if (intent !== null && isNoWrite(intent)) {
      const cause = intentCause(intent);
      if (cause !== null) validateNoWriteCheckpoint(checkpoint, cause, intent);
    }
    return {
      generationId: checkpoint.generationId,
      class: 1,
      reason:
        checkpoint.evictedAt !== undefined
          ? 'evicted'
          : deletedParent
            ? 'deleted-parent'
            : 'expired',
      sweep: true,
      append: false,
      outcome: intent ?? {
        winningState: 'interrupted',
        rootError: null,
        disposition: { kind: 'canonical' },
        tools: frozenTools(checkpoint, null),
      },
      tools: frozenTools(checkpoint, null),
      content: '',
      reasoning: '',
      terminalState: initialTerminal
        ? (checkpoint.state as TerminalGenerationState)
        : 'interrupted',
      rootError: rootError(intent),
      assignTerminalAt: false,
      allocateTerminalId: false,
      highWater: water,
    };
  }

  // Class 2: malformed/conflict parent or group has priority over group scan.
  if (malformedParent || conflictGroup) {
    const cause: NoWriteCause = malformedParent ? 'malformed_parent' : 'group_conflict';
    if (intent !== null && !isNoWrite(intent))
      fail('Canonical intent with malformed/conflict parent');
    if (isNoWrite(intent)) {
      if (intentCause(intent) !== cause) fail('Wrong no-write cause for malformed/conflict parent');
      validateNoWriteCheckpoint(checkpoint, cause, intent);
    } else if (initialTerminal) {
      fail('Terminal malformed/conflict record lacks matching no-write intent');
    }
    const mapping = mappedNoWrite(cause);
    const outcome: OutcomeIntent = intent ?? {
      winningState: mapping.state,
      rootError: null,
      disposition: { kind: 'no-write', noWriteCause: cause },
    };
    return {
      generationId: checkpoint.generationId,
      class: 2,
      reason: cause,
      sweep: false,
      append: false,
      outcome,
      tools: frozenTools(checkpoint, null),
      content: '',
      reasoning: '',
      terminalState: mapping.state,
      rootError: rootError(intent),
      noWriteCause: cause,
      assignTerminalAt: checkpoint.terminalAt === undefined,
      allocateTerminalId: checkpoint.terminalEventId === undefined,
      highWater: water,
    };
  }

  // Class 3: durable no-write intent with an otherwise valid parent/group.
  if (isNoWrite(intent)) {
    const cause = intentCause(intent);
    if (cause === null) fail('Missing no-write cause');
    validateNoWriteCheckpoint(checkpoint, cause, intent);
    const mapping = mappedNoWrite(cause);
    return {
      generationId: checkpoint.generationId,
      class: 3,
      reason: cause,
      sweep: false,
      append: false,
      outcome: intent,
      tools: frozenTools(checkpoint, null),
      content: '',
      reasoning: '',
      terminalState: mapping.state,
      rootError: rootError(intent),
      noWriteCause: cause,
      assignTerminalAt: checkpoint.terminalAt === undefined,
      allocateTerminalId: checkpoint.terminalEventId === undefined,
      highWater: water,
    };
  }

  // Class 4: complete post-rename group; never append or rewrite immutable evidence.
  if (completeGroup) {
    if (intent === null) fail('Complete group has no outcome/recoveryIntent');
    const winningState = intent.winningState;
    return {
      generationId: checkpoint.generationId,
      class: 4,
      reason: 'complete-group',
      sweep: false,
      append: false,
      outcome: intent,
      tools: frozenTools(checkpoint, isRecoveryIntent(intent) ? intent : null),
      content: parent.group.assistant?.body ?? '',
      reasoning: parent.group.reasoning?.body ?? '',
      terminalState: winningState,
      rootError: rootError(intent),
      assignTerminalAt: checkpoint.terminalAt === undefined,
      allocateTerminalId: checkpoint.terminalEventId === undefined,
      highWater: water,
    };
  }

  // Class 5: explicit crash mapping for accepted nonterminal work with no group.
  if (initialTerminal) fail('Terminal record without a complete group or valid no-write class');
  if (checkpoint.state === GenerationState.COMMIT_PENDING && intent === null) {
    fail('commitPending lacks mandatory outcome');
  }
  if (
    intent !== null &&
    !isNoWrite(intent) &&
    intent.winningState === 'interrupted' &&
    !isRecoveryIntent(intent)
  ) {
    fail('Invalid interrupted outcome without recoveryIntent');
  }
  const recoveryIntent: RecoveryIntent = isRecoveryIntent(intent)
    ? intent
    : {
        winningState: 'interrupted',
        rootError: rootError(intent),
        disposition: { kind: 'canonical' },
        tools: frozenTools(checkpoint, null),
      };
  validateRecoveryIntent(recoveryIntent);
  return {
    generationId: checkpoint.generationId,
    class: 5,
    reason: 'interrupted-recovery',
    sweep: false,
    append: true,
    outcome: recoveryIntent,
    tools: frozenTools(checkpoint, recoveryIntent),
    content: wal.records
      .filter((record) => record.kind === 'content')
      .map((record) => record.payload)
      .join(''),
    reasoning: wal.records
      .filter((record) => record.kind === 'reasoning')
      .map((record) => record.payload)
      .join(''),
    terminalState: 'interrupted',
    rootError: recoveryIntent.rootError,
    assignTerminalAt: checkpoint.terminalAt === undefined,
    allocateTerminalId: checkpoint.terminalEventId === undefined,
    highWater: water,
  };
}

/** Classify the entire inventory before returning any mutable plan. */
export function classifyRecoveryInventory(
  records: readonly RecoveryRecordEvidence[],
  options: { startupNow: number; retentionMs: number },
): RecoveryPlan[] {
  // Deliberately no mutation in this loop; callers apply plans only after it
  // returns successfully for every record.
  return records.map((record) => classifyRecovery(record, options));
}

export function assertRecoveryArtifactInventory(
  checkpointIds: readonly string[],
  walIds: readonly string[],
): void {
  const checkpoints = new Set(checkpointIds);
  for (const id of walIds) {
    if (!checkpoints.has(id)) throw new RecoveryEvidenceError(`Orphan WAL for ${id}`);
  }
}

export function validateRecoveryWalOrEvidence(
  checkpoint: GenerationCheckpoint,
  wal: WalReadResult,
  validatePrefix: (checkpoint: GenerationCheckpoint, wal: WalReadResult) => void,
): void {
  if (checkpoint.walBytes > 0 && wal.bytes.length === 0) {
    throw new WalValidationError('Required WAL is missing');
  }
  validatePrefix(checkpoint, wal);
}

export { CheckpointValidationError };
