import { describe, expect, it } from 'vitest';

import type { Conversation } from '@shared/conversation';

import type { Logger } from '../logger';
import {
  assembleHistoricalPrompt,
  assembleInitialPrompt,
  fallbackTokenCount,
  InitialContextTooLargeError,
} from './prompt';

const STAMP = '2026-01-01T00:00:00.000Z';
const USER = '11111111-1111-1111-1111-111111111111';
const NEW_USER = '22222222-2222-2222-2222-222222222222';
const ASSISTANT = '33333333-3333-3333-3333-333333333333';
const TOOL = '44444444-4444-4444-4444-444444444444';
const SYSTEM = '55555555-5555-5555-5555-555555555555';

function conversation(messages: Conversation['messages']): Conversation {
  return { formatVersion: 1, title: 't', createdAt: STAMP, updatedAt: STAMP, messages };
}

describe('historical/initial prompt assembly', () => {
  it('INV-07: skips reasoning and every canonical tool with zero prompt cost', () => {
    const base = conversation([
      { type: 'system', id: SYSTEM, body: 'system' },
      { type: 'user', id: USER, body: 'older' },
      { type: 'assistant', id: ASSISTANT, body: 'answer', status: 'complete' },
      { type: 'user', id: NEW_USER, body: 'new' },
    ]);
    const withTools = conversation([
      { type: 'system', id: SYSTEM, body: 'system' },
      { type: 'user', id: USER, body: 'older' },
      {
        type: 'tool',
        id: TOOL,
        assistantId: ASSISTANT,
        callId: 'secret-call',
        name: 'secret-tool',
        arguments: '{"secret":true}',
        status: 'complete',
        body: 'secret result',
      },
      { type: 'reasoning', id: ASSISTANT, body: 'secret reasoning' },
      { type: 'assistant', id: ASSISTANT, body: 'answer', status: 'complete' },
      { type: 'user', id: NEW_USER, body: 'new' },
    ]);
    const logs: Array<{ message: string; fields: unknown }> = [];
    const logger: Logger = {
      debug() {},
      info(message, fields) {
        logs.push({ message, fields });
      },
      warn() {},
      error() {},
    };
    const projected = assembleHistoricalPrompt(withTools, logger, 'c');
    expect(projected.omittedToolCount).toBe(1);
    expect(projected.entries.map((entry) => entry.message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ]);
    expect(logs).toEqual([
      {
        message: 'historical tool blocks omitted from prompt',
        fields: { conversationId: 'c', count: 1 },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain('secret');

    const options = {
      conversationId: 'c',
      newestUserMessageId: NEW_USER,
      requestId: 'r',
      model: 'm',
      maxOutputTokens: 1,
    };
    const baseline = assembleInitialPrompt({
      ...options,
      conversation: base,
      defaultContextTokens: 10_000,
    });
    const canonicalTools = assembleInitialPrompt({
      ...options,
      conversation: withTools,
      defaultContextTokens: 10_000,
    });
    expect(canonicalTools.serializedBody).toBe(baseline.serializedBody);
    expect(canonicalTools.tokenCount).toBe(baseline.tokenCount);
    expect(canonicalTools.omittedToolCount).toBe(1);
    expect(baseline.omittedToolCount).toBe(0);

    const truncatedBaseline = assembleInitialPrompt({
      ...options,
      conversation: base,
      defaultContextTokens: baseline.tokenCount,
    });
    const truncatedTools = assembleInitialPrompt({
      ...options,
      conversation: withTools,
      defaultContextTokens: baseline.tokenCount,
    });
    expect(truncatedBaseline.droppedHistoryCount).toBeGreaterThan(0);
    expect(truncatedTools.droppedHistoryCount).toBe(truncatedBaseline.droppedHistoryCount);
    expect(truncatedTools.serializedBody).toBe(truncatedBaseline.serializedBody);
    expect(truncatedTools.tokenCount).toBe(truncatedBaseline.tokenCount);
  });

  it('puts all system messages first and skips empty assistant bodies', () => {
    const result = assembleHistoricalPrompt(
      conversation([
        { type: 'user', id: USER, body: 'u' },
        { type: 'system', id: SYSTEM, body: 's' },
        { type: 'assistant', id: ASSISTANT, body: '', status: 'complete' },
      ]),
    );
    expect(result.entries.map((entry) => entry.message)).toEqual([
      { role: 'system', content: 's' },
      { role: 'user', content: 'u' },
    ]);
  });

  it('uses exact serialized-body fallback bytes and drops only oldest eligible history', () => {
    const value = conversation([
      { type: 'system', id: SYSTEM, body: 's' },
      { type: 'user', id: USER, body: 'old old old' },
      { type: 'assistant', id: ASSISTANT, body: 'older answer', status: 'complete' },
      { type: 'user', id: NEW_USER, body: 'new' },
    ]);
    const full = assembleInitialPrompt({
      conversation: value,
      conversationId: 'c',
      newestUserMessageId: NEW_USER,
      requestId: 'r',
      model: 'm',
      maxOutputTokens: 1,
      defaultContextTokens: 10_000,
    });
    const fullTokens = fallbackTokenCount(full.serializedBody);
    const truncated = assembleInitialPrompt({
      conversation: value,
      conversationId: 'c',
      newestUserMessageId: NEW_USER,
      requestId: 'r',
      model: 'm',
      maxOutputTokens: 1,
      defaultContextTokens: fullTokens + 1,
    });
    expect(truncated.tokenCount).toBe(fullTokens);
    expect(truncated.droppedHistoryCount).toBe(0);
    const smaller = assembleInitialPrompt({
      conversation: value,
      conversationId: 'c',
      newestUserMessageId: NEW_USER,
      requestId: 'r',
      model: 'm',
      maxOutputTokens: 1,
      defaultContextTokens: fullTokens - 1,
    });
    expect(smaller.droppedHistoryCount).toBeGreaterThan(0);
    expect(smaller.request.messages.at(-1)).toEqual({ role: 'user', content: 'new' });
    expect(smaller.request.messages[0]).toEqual({ role: 'system', content: 's' });
    expect(smaller.tokenCount).toBe(fallbackTokenCount(smaller.serializedBody));
  });

  it('throws the exact initial-budget error when fixed cost plus newest user cannot fit', () => {
    const value = conversation([{ type: 'user', id: NEW_USER, body: 'x'.repeat(1000) }]);
    expect(() =>
      assembleInitialPrompt({
        conversation: value,
        conversationId: 'c',
        newestUserMessageId: NEW_USER,
        requestId: 'r',
        model: 'm',
        maxOutputTokens: 1,
        defaultContextTokens: 2,
      }),
    ).toThrow(InitialContextTooLargeError);
  });
});
