/**
 * Canonical conversation model and explicit browser DTOs (Phase 3).
 *
 * The Markdown model is shared so the server and tests use precisely the same
 * field names.  API responses are built field-by-field; no storage record is
 * ever spread into a response.
 */

export const CONVERSATION_FORMAT_VERSION = 1 as const;

export const ConversationBlockType = {
  SYSTEM: 'system',
  USER: 'user',
  REASONING: 'reasoning',
  ASSISTANT: 'assistant',
  TOOL: 'tool',
} as const;

export type ConversationBlockType =
  (typeof ConversationBlockType)[keyof typeof ConversationBlockType];

export const ConversationBlockStatus = {
  COMPLETE: 'complete',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  TIMED_OUT: 'timed_out',
  INTERRUPTED: 'interrupted',
} as const;

export type ConversationBlockStatus =
  (typeof ConversationBlockStatus)[keyof typeof ConversationBlockStatus];

interface BlockBase {
  id: string;
  body: string;
}

export interface SystemBlock extends BlockBase {
  type: 'system';
}

export interface UserBlock extends BlockBase {
  type: 'user';
  attachments?: string[];
}

export interface ReasoningBlock extends BlockBase {
  type: 'reasoning';
}

export interface AssistantBlock extends BlockBase {
  type: 'assistant';
  status: ConversationBlockStatus;
  /** Legacy opaque v1 values; these are informational, not dispatch config. */
  provider?: string;
  model?: string;
}

export interface ToolBlock extends BlockBase {
  type: 'tool';
  assistantId: string;
  callId: string;
  name: string;
  /** Preserved inner JSON object text, not a parsed/normalized object. */
  arguments: string;
  status: ConversationBlockStatus;
}

export type ConversationBlock =
  SystemBlock | UserBlock | ReasoningBlock | AssistantBlock | ToolBlock;

export interface Conversation {
  formatVersion: typeof CONVERSATION_FORMAT_VERSION;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ConversationBlock[];
}

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  malformed: boolean;
}

export interface ConversationDetail {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ConversationBlock[];
}

export interface ConversationListResponse {
  conversations: ConversationSummary[];
}

export function createConversationSummary(value: ConversationSummary): ConversationSummary {
  return {
    id: value.id,
    title: value.title,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    messageCount: value.messageCount,
    malformed: value.malformed,
  };
}

export function createConversationListResponse(
  conversations: readonly ConversationSummary[],
): ConversationListResponse {
  return { conversations: conversations.map(createConversationSummary) };
}

/** Explicitly copies every canonical block field into a browser DTO. */
export function createConversationBlockDto(block: ConversationBlock): ConversationBlock {
  switch (block.type) {
    case 'system':
      return { type: 'system', id: block.id, body: block.body };
    case 'user':
      return block.attachments === undefined
        ? { type: 'user', id: block.id, body: block.body }
        : {
            type: 'user',
            id: block.id,
            body: block.body,
            attachments: [...block.attachments],
          };
    case 'reasoning':
      return { type: 'reasoning', id: block.id, body: block.body };
    case 'assistant':
      return {
        type: 'assistant',
        id: block.id,
        body: block.body,
        status: block.status,
        ...(block.provider === undefined ? {} : { provider: block.provider }),
        ...(block.model === undefined ? {} : { model: block.model }),
      };
    case 'tool':
      return {
        type: 'tool',
        id: block.id,
        body: block.body,
        assistantId: block.assistantId,
        callId: block.callId,
        name: block.name,
        arguments: block.arguments,
        status: block.status,
      };
  }
}

export function createConversationDetail(
  id: string,
  conversation: Conversation,
): ConversationDetail {
  return {
    id,
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    messages: conversation.messages.map(createConversationBlockDto),
  };
}

export function isCanonicalUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
  );
}
