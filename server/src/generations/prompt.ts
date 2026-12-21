import type { Conversation } from '@shared/conversation';
import type { GenerationMessage } from '@shared/generation';

import type { Logger } from '../logger';
import { fallbackTokenCount, type ExactBodyTokenCounter } from '../providers/counting';
import { serializeProviderChatRequest, type ProviderChatRequest } from '../providers/types';

export { fallbackTokenCount } from '../providers/counting';

export interface PromptEntry {
  id: string;
  message: GenerationMessage;
  system: boolean;
}

export interface HistoricalPrompt {
  entries: PromptEntry[];
  omittedToolCount: number;
}

export interface InitialPromptResult {
  request: ProviderChatRequest;
  serializedBody: string;
  tokenCount: number;
  omittedToolCount: number;
  droppedHistoryCount: number;
}

export class InitialContextTooLargeError extends Error {
  constructor(
    readonly userMessageId: string,
    readonly tokenCount: number,
    readonly budgetTokens: number,
  ) {
    super('The newest user message exceeds the context budget');
    this.name = 'InitialContextTooLargeError';
  }
}

/** Canonical history only: reasoning and every tool block are never replayed. */
export function assembleHistoricalPrompt(
  conversation: Conversation,
  logger?: Logger,
  conversationId?: string,
): HistoricalPrompt {
  const systems: PromptEntry[] = [];
  const conversational: PromptEntry[] = [];
  let omittedToolCount = 0;
  for (const block of conversation.messages) {
    if (block.type === 'tool') {
      omittedToolCount += 1;
      continue;
    }
    if (block.type === 'reasoning') continue;
    if (block.type === 'system') {
      systems.push({
        id: block.id,
        message: { role: 'system', content: block.body },
        system: true,
      });
      continue;
    }
    if (block.type === 'assistant' && block.body.length === 0) continue;
    if (block.type === 'user' || block.type === 'assistant') {
      conversational.push({
        id: block.id,
        message: { role: block.type, content: block.body },
        system: false,
      });
    }
  }
  if (omittedToolCount > 0) {
    // Deliberately no tool arguments, call ids, or result bodies in this log.
    logger?.info('historical tool blocks omitted from prompt', {
      conversationId,
      count: omittedToolCount,
    });
  }
  return { entries: [...systems, ...conversational], omittedToolCount };
}

/**
 * Assemble and truncate the exact initial request.  Only older non-system
 * entries are droppable; the newest user and every system message are fixed.
 */
export function assembleInitialPrompt(options: {
  conversation: Conversation;
  conversationId: string;
  newestUserMessageId: string;
  requestId: string;
  model: string;
  maxOutputTokens: number;
  defaultContextTokens: number;
  logger?: Logger;
}): InitialPromptResult {
  const historical = assembleHistoricalPrompt(
    options.conversation,
    options.logger,
    options.conversationId,
  );
  const systems = historical.entries.filter((entry) => entry.system);
  const nonSystem = historical.entries.filter((entry) => !entry.system);
  const newestIndex = nonSystem.findIndex((entry) => entry.id === options.newestUserMessageId);
  if (newestIndex < 0) throw new TypeError('Newest canonical user is missing from prompt history');
  const newest = nonSystem[newestIndex];
  if (newest === undefined) throw new TypeError('Newest canonical user is missing');
  const droppable = nonSystem.filter((_, index) => index !== newestIndex);
  const budgetTokens = options.defaultContextTokens - options.maxOutputTokens;
  let droppedHistoryCount = 0;

  for (;;) {
    const entries = [...systems, ...droppable, newest];
    const request: ProviderChatRequest = {
      requestId: options.requestId,
      model: options.model,
      messages: entries.map((entry) => ({ ...entry.message })),
      maxOutputTokens: options.maxOutputTokens,
    };
    const serializedBody = serializeProviderChatRequest(request);
    const tokenCount = fallbackTokenCount(serializedBody);
    if (tokenCount <= budgetTokens) {
      return {
        request,
        serializedBody,
        tokenCount,
        omittedToolCount: historical.omittedToolCount,
        droppedHistoryCount,
      };
    }
    if (droppable.length === 0) {
      throw new InitialContextTooLargeError(options.newestUserMessageId, tokenCount, budgetTokens);
    }
    droppable.shift();
    droppedHistoryCount += 1;
  }
}

/**
 * Phase 5 policy-aware variant. The counter receives the complete exact body
 * for every candidate; no estimated per-message or generic tokenize count is
 * substituted. The synchronous function above remains the legacy fallback API.
 */
export async function assembleInitialPromptWithPolicy(options: {
  conversation: Conversation;
  conversationId: string;
  newestUserMessageId: string;
  requestId: string;
  model: string;
  maxOutputTokens: number;
  contextTokens: number;
  countTokens: ExactBodyTokenCounter;
  logger?: Logger;
}): Promise<InitialPromptResult> {
  const historical = assembleHistoricalPrompt(
    options.conversation,
    options.logger,
    options.conversationId,
  );
  const systems = historical.entries.filter((entry) => entry.system);
  const nonSystem = historical.entries.filter((entry) => !entry.system);
  const newestIndex = nonSystem.findIndex((entry) => entry.id === options.newestUserMessageId);
  if (newestIndex < 0) throw new TypeError('Newest canonical user is missing from prompt history');
  const newest = nonSystem[newestIndex];
  if (newest === undefined) throw new TypeError('Newest canonical user is missing');
  const droppable = nonSystem.filter((_, index) => index !== newestIndex);
  const budgetTokens = options.contextTokens - options.maxOutputTokens;
  let droppedHistoryCount = 0;

  for (;;) {
    const entries = [...systems, ...droppable, newest];
    const request: ProviderChatRequest = {
      requestId: options.requestId,
      model: options.model,
      messages: entries.map((entry) => ({ ...entry.message })),
      maxOutputTokens: options.maxOutputTokens,
    };
    const serializedBody = serializeProviderChatRequest(request);
    const tokenCount = await options.countTokens(serializedBody);
    if (tokenCount <= budgetTokens) {
      return {
        request,
        serializedBody,
        tokenCount,
        omittedToolCount: historical.omittedToolCount,
        droppedHistoryCount,
      };
    }
    if (droppable.length === 0) {
      throw new InitialContextTooLargeError(options.newestUserMessageId, tokenCount, budgetTokens);
    }
    droppable.shift();
    droppedHistoryCount += 1;
  }
}
