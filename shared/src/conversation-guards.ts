import {
  isCanonicalUuid,
  type ConversationBlock,
  type ConversationDetail,
  type ConversationListResponse,
  type ConversationSummary,
} from './conversation';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

export function isConversationBlock(value: unknown): value is ConversationBlock {
  if (!isRecord(value) || !isCanonicalUuid(value.id) || typeof value.body !== 'string') {
    return false;
  }
  const common = ['type', 'id', 'body'];
  switch (value.type) {
    case 'system':
    case 'reasoning':
      return exactKeys(value, common);
    case 'user':
      return (
        (exactKeys(value, common) || exactKeys(value, [...common, 'attachments'])) &&
        (value.attachments === undefined ||
          (Array.isArray(value.attachments) &&
            value.attachments.length >= 1 &&
            value.attachments.length <= 10 &&
            value.attachments.every(isCanonicalUuid)))
      );
    case 'assistant':
      return (
        ['complete', 'cancelled', 'failed', 'timed_out', 'interrupted'].includes(
          value.status as string,
        ) &&
        (exactKeys(value, [...common, 'status']) ||
          exactKeys(value, [...common, 'status', 'provider']) ||
          exactKeys(value, [...common, 'status', 'model']) ||
          exactKeys(value, [...common, 'status', 'provider', 'model'])) &&
        optionalString(value.provider) &&
        optionalString(value.model)
      );
    case 'tool':
      return (
        exactKeys(value, [...common, 'assistantId', 'callId', 'name', 'arguments', 'status']) &&
        isCanonicalUuid(value.assistantId) &&
        typeof value.callId === 'string' &&
        typeof value.name === 'string' &&
        typeof value.arguments === 'string' &&
        ['complete', 'cancelled', 'failed', 'timed_out', 'interrupted'].includes(
          value.status as string,
        )
      );
    default:
      return false;
  }
}

export function isConversationSummary(value: unknown): value is ConversationSummary {
  return (
    isRecord(value) &&
    exactKeys(value, ['id', 'title', 'createdAt', 'updatedAt', 'messageCount', 'malformed']) &&
    isCanonicalUuid(value.id) &&
    typeof value.title === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.messageCount === 'number' &&
    Number.isSafeInteger(value.messageCount) &&
    value.messageCount >= 0 &&
    typeof value.malformed === 'boolean'
  );
}

export function isConversationDetail(value: unknown): value is ConversationDetail {
  return (
    isRecord(value) &&
    exactKeys(value, ['id', 'title', 'createdAt', 'updatedAt', 'messages']) &&
    isCanonicalUuid(value.id) &&
    typeof value.title === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    Array.isArray(value.messages) &&
    value.messages.every(isConversationBlock)
  );
}

export function isConversationListResponse(value: unknown): value is ConversationListResponse {
  return (
    isRecord(value) &&
    exactKeys(value, ['conversations']) &&
    Array.isArray(value.conversations) &&
    value.conversations.every(isConversationSummary)
  );
}
