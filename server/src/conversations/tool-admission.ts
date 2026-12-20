import { isCanonicalUuid, type Conversation, type ToolBlock } from '@shared/conversation';
import {
  canonicalBodyError,
  normalizeCanonicalBody,
  toolArgumentsError,
  toolCallIdError,
  toolNameError,
} from '@shared/conversation-format';

export type ToolAdmissionErrorCode =
  | 'PARENT_UNAVAILABLE'
  | 'INVALID_TOOL_ID'
  | 'INVALID_ASSISTANT_ID'
  | 'INVALID_CALL_ID'
  | 'INVALID_TOOL_NAME'
  | 'INVALID_ARGUMENTS'
  | 'INVALID_STATUS'
  | 'INVALID_RESULT_BODY'
  | 'DUPLICATE_TOOL_ID'
  | 'DUPLICATE_CALL_ID';

export class ToolAdmissionError extends Error {
  constructor(readonly code: ToolAdmissionErrorCode) {
    super(code);
    this.name = 'ToolAdmissionError';
  }
}

const STATUSES = new Set(['complete', 'cancelled', 'failed', 'timed_out', 'interrupted']);

/**
 * Pure pre-execution writer admission.  The caller must first establish the
 * parent existence/non-deletion/validity under the conversation lock; passing
 * null models that failed first condition and performs no external side effect.
 */
export function admitToolBlock(
  parent: Conversation | null,
  candidate: ToolBlock,
  alreadyAdmitted: readonly ToolBlock[] = [],
): ToolBlock {
  if (parent === null) throw new ToolAdmissionError('PARENT_UNAVAILABLE');
  if (!isCanonicalUuid(candidate.id)) throw new ToolAdmissionError('INVALID_TOOL_ID');
  if (!isCanonicalUuid(candidate.assistantId)) {
    throw new ToolAdmissionError('INVALID_ASSISTANT_ID');
  }
  if (toolCallIdError(candidate.callId) !== null) {
    throw new ToolAdmissionError('INVALID_CALL_ID');
  }
  if (toolNameError(candidate.name) !== null) {
    throw new ToolAdmissionError('INVALID_TOOL_NAME');
  }
  if (toolArgumentsError(candidate.arguments) !== null) {
    throw new ToolAdmissionError('INVALID_ARGUMENTS');
  }
  if (!STATUSES.has(candidate.status)) throw new ToolAdmissionError('INVALID_STATUS');
  if (canonicalBodyError(candidate.body) !== null) {
    // Raw result text is normalized before native return/persistence.  An
    // unpaired surrogate is rejected by the normalizer below, not silently
    // replaced or emitted.
    try {
      normalizeCanonicalBody(candidate.body);
    } catch {
      throw new ToolAdmissionError('INVALID_RESULT_BODY');
    }
  }
  const all = [...parent.messages, ...alreadyAdmitted];
  if (all.some((block) => block.id === candidate.id)) {
    throw new ToolAdmissionError('DUPLICATE_TOOL_ID');
  }
  const duplicateCall = all.some(
    (block) =>
      block.type === 'tool' &&
      block.assistantId === candidate.assistantId &&
      block.callId === candidate.callId,
  );
  if (duplicateCall) throw new ToolAdmissionError('DUPLICATE_CALL_ID');
  return { ...candidate, body: normalizeCanonicalBody(candidate.body) };
}

export const validateToolAdmission = admitToolBlock;
