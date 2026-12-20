import { describe, expect, it } from 'vitest';

import type { Conversation, ToolBlock } from '@shared/conversation';
import { ToolAdmissionError, admitToolBlock } from './tool-admission';

const STAMP = '2026-01-01T00:00:00.000Z';
const ASSISTANT = '11111111-1111-1111-1111-111111111111';
const TOOL = '22222222-2222-2222-2222-222222222222';
const OTHER_TOOL = '33333333-3333-3333-3333-333333333333';

function parent(): Conversation {
  return {
    formatVersion: 1,
    title: 't',
    createdAt: STAMP,
    updatedAt: STAMP,
    messages: [
      {
        type: 'tool',
        id: OTHER_TOOL,
        assistantId: ASSISTANT,
        callId: 'existing',
        name: 'search',
        arguments: '{}',
        status: 'complete',
        body: 'old',
      },
      { type: 'assistant', id: ASSISTANT, body: 'answer', status: 'complete' },
    ],
  };
}

function candidate(): ToolBlock {
  return {
    type: 'tool',
    id: TOOL,
    assistantId: ASSISTANT,
    callId: 'new',
    name: 'search',
    arguments: '{"query":"x"}',
    status: 'complete',
    body: 'result\n',
  };
}

describe('tool writer admission', () => {
  it('validates fields and normalizes result bodies without side effects', () => {
    const result = admitToolBlock(parent(), candidate());
    expect(result.body).toBe('result');
    expect(result.arguments).toBe('{"query":"x"}');
  });

  it('fails closed for a missing parent, duplicate ids/calls, and invalid decoded domains', () => {
    expect(() => admitToolBlock(null, candidate())).toThrow(ToolAdmissionError);
    expect(() => admitToolBlock(parent(), { ...candidate(), id: OTHER_TOOL })).toThrow(
      /DUPLICATE_TOOL_ID/,
    );
    expect(() => admitToolBlock(parent(), { ...candidate(), callId: 'existing' })).toThrow(
      /DUPLICATE_CALL_ID/,
    );
    expect(() => admitToolBlock(parent(), { ...candidate(), callId: '\ud800' })).toThrow(
      /INVALID_CALL_ID/,
    );
    expect(() => admitToolBlock(parent(), { ...candidate(), arguments: '{"x":1,"x":2}' })).toThrow(
      /INVALID_ARGUMENTS/,
    );
    expect(() => admitToolBlock(parent(), { ...candidate(), body: '\ud800' })).toThrow(
      /INVALID_RESULT_BODY/,
    );
  });

  it('scopes call-id uniqueness to the parent assistant', () => {
    const otherParent = '44444444-4444-4444-4444-444444444444';
    expect(() =>
      admitToolBlock(parent(), { ...candidate(), assistantId: otherParent, callId: 'existing' }),
    ).not.toThrow();
  });
});
