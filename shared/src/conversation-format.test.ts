import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { Conversation, ConversationBlock } from './conversation';
import {
  CanonicalBodyNormalizer,
  canonicalBodyError,
  normalizeCanonicalBody,
  parseConversation,
  serializeConversation,
  titleFromFirstUserMessage,
  toolArgumentsError,
  validateCanonicalBody,
  validateToolArguments,
} from './conversation-format';

const ID = '11111111-1111-1111-1111-111111111111';
const USER_ID = '22222222-2222-2222-2222-222222222222';
const ASSISTANT_ID = '33333333-3333-3333-3333-333333333333';
const TOOL_ID = '44444444-4444-4444-4444-444444444444';
const ATTACHMENT_ID = '55555555-5555-5555-5555-555555555555';
const STAMP = '2026-01-02T03:04:05.006Z';

function conversation(messages: ConversationBlock[] = []): Conversation {
  return {
    formatVersion: 1,
    title: 'New conversation',
    createdAt: STAMP,
    updatedAt: STAMP,
    messages,
  };
}

function allBlocks(): Conversation {
  return conversation([
    { type: 'system', id: ID, body: 'Be concise.' },
    { type: 'user', id: USER_ID, body: 'Hello', attachments: [ATTACHMENT_ID] },
    {
      type: 'tool',
      id: TOOL_ID,
      assistantId: ASSISTANT_ID,
      callId: 'call-01',
      name: 'web_search',
      arguments: '{"query":"Mistral"}',
      status: 'complete',
      body: 'result',
    },
    { type: 'reasoning', id: ASSISTANT_ID, body: 'Think' },
    {
      type: 'assistant',
      id: ASSISTANT_ID,
      body: 'Answer',
      status: 'complete',
      provider: 'local',
      model: 'qwen',
    },
  ]);
}

function frontMatter(overrides: Partial<Conversation> = {}): string {
  const value = { ...conversation(), ...overrides };
  return `---\nformatVersion: ${value.formatVersion}\ntitle: ${JSON.stringify(value.title)}\ncreatedAt: ${JSON.stringify(value.createdAt)}\nupdatedAt: ${JSON.stringify(value.updatedAt)}\n---\n`;
}

function expectRoundTrip(original: Conversation): string {
  const serialized = serializeConversation(original);
  const parsed = parseConversation(serialized);
  if (!parsed.ok) throw new Error(`Expected valid canonical Markdown: ${parsed.reason}`);
  expect(parsed.value).toEqual(original);
  expect(serializeConversation(parsed.value)).toBe(serialized);
  return serialized;
}

describe('conversation format v1 (INV-09)', () => {
  it('INV-09: round-trips every block type and every attribute', () => {
    const original = allBlocks();
    const serialized = serializeConversation(original);
    const parsed = parseConversation(serialized);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual(original);
    expect(serializeConversation(parsed.value)).toBe(serialized);
    expect(serialized).toContain(
      `<!-- cc:tool id=${TOOL_ID} assistantId=${ASSISTANT_ID} callId="call-01" name="web_search" arguments="{\\"query\\":\\"Mistral\\"}" status=complete -->`,
    );
    expect(serialized).toContain(
      `<!-- cc:assistant id=${ASSISTANT_ID} status=complete provider="local" model="qwen" -->`,
    );
  });

  it('INV-09: accepts BOM, mixed CRLF/LF, arbitrary attribute order, and zero messages', () => {
    const canonical = serializeConversation(allBlocks());
    const mixed = `\uFEFF${canonical.replace(/\n/g, '\r\n').replace('\r\n\r\n<!-- cc:user', '\n\n<!-- cc:user')}`;
    const parsed = parseConversation(mixed);
    expect(parsed.ok).toBe(true);
    const zero = parseConversation(`\uFEFF${frontMatter().replace(/\n/g, '\r\n')}`);
    expect(zero).toEqual({ ok: true, value: conversation() });
  });

  it('INV-09: property-based valid canonical body models round-trip exactly', () => {
    const line = fc.oneof(
      fc.constant(''),
      fc.constant(' '),
      fc.constant('\t'),
      fc.constant('trailing  '),
      fc.constant('\\'),
      fc.constant('\\\\'),
      fc.constant('<!-- cc:user id=not-a-delimiter'),
      fc.constant('  <!-- cc:tool'),
      fc.constant('\r'),
      fc.constant('hello'),
      fc.constant('€ 😀'),
      fc
        .array(fc.constantFrom('a', 'Z', '0', 'é', '😀'), { maxLength: 12 })
        .map((chars) => chars.join('')),
    );
    const body = fc
      .array(line, { minLength: 0, maxLength: 8 })
      .map((lines) => lines.join('\n'))
      .filter(validateCanonicalBody);
    fc.assert(
      fc.property(body, (value) => {
        const original = conversation([{ type: 'user', id: USER_ID, body: value }]);
        const serialized = serializeConversation(original);
        const parsed = parseConversation(serialized);
        return (
          parsed.ok &&
          JSON.stringify(parsed.value) === JSON.stringify(original) &&
          serializeConversation(parsed.value) === serialized
        );
      }),
      { numRuns: 250 },
    );
  });

  it('INV-09: exhaustively round-trips small valid bodies containing CR runs', () => {
    const alphabet = ['a', '\n', '\r', ' '];
    let checked = 0;
    const visit = (body: string, remaining: number): void => {
      if (validateCanonicalBody(body)) {
        const original = conversation([{ type: 'user', id: USER_ID, body }]);
        const serialized = serializeConversation(original);
        const parsed = parseConversation(serialized);
        if (!parsed.ok || JSON.stringify(parsed.value) !== JSON.stringify(original)) {
          throw new Error(`CR exhaustive round-trip failed for ${JSON.stringify(body)}`);
        }
        expect(serializeConversation(parsed.value)).toBe(serialized);
        checked += 1;
      }
      if (remaining === 0) return;
      for (const character of alphabet) visit(body + character, remaining - 1);
    };

    visit('', 6);
    expect(checked).toBe(2341);
  }, 30_000);

  it('INV-09: property-based CR-heavy valid models round-trip across multiple messages', () => {
    const body = fc
      .array(fc.constantFrom('a', '\r', '\n', ' ', '\\'), { maxLength: 32 })
      .map((characters) => characters.join(''))
      .filter(validateCanonicalBody);
    const bodies = fc.array(body, { minLength: 1, maxLength: 3 });
    const ids = [USER_ID, ID, ASSISTANT_ID] as const;

    fc.assert(
      fc.property(bodies, (values) => {
        const original = conversation(
          values.map((value, index) => ({ type: 'user', id: ids[index]!, body: value })),
        );
        const serialized = serializeConversation(original);
        const parsed = parseConversation(serialized);
        return (
          parsed.ok &&
          JSON.stringify(parsed.value) === JSON.stringify(original) &&
          serializeConversation(parsed.value) === serialized
        );
      }),
      { numRuns: 300 },
    );
  });

  it('INV-09: preserves legacy escaped unpaired surrogates in provider and model', () => {
    const original = conversation([
      {
        type: 'assistant',
        id: ASSISTANT_ID,
        body: 'legacy',
        status: 'complete',
        provider: '\ud800',
        model: '\udfff',
      },
    ]);
    const serialized = serializeConversation(original);
    expect(serialized).toContain('provider="\\ud800"');
    expect(serialized).toContain('model="\\udfff"');
    const parsed = parseConversation(serialized);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toEqual(original);
  });

  it('INV-09: round-trips a terminal lone CR without confusing it with raw CRLF', () => {
    const original = conversation([{ type: 'user', id: USER_ID, body: 'a\r' }]);
    const serialized = serializeConversation(original);
    const parsed = parseConversation(serialized);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toEqual(original);
    expect(serializeConversation(parsed.ok ? parsed.value : original)).toBe(serialized);
    expect(parseConversation(`${frontMatter()}\n<!-- cc:user id=${USER_ID} -->\na\r\n`).ok).toBe(
      true,
    );
  });

  it('INV-09: stuffs framing CR and preserves internal CR runs across multiple messages', () => {
    const original = conversation([
      { type: 'user', id: USER_ID, body: 'first\r' },
      { type: 'user', id: ID, body: 'second\r\r' },
      { type: 'user', id: ASSISTANT_ID, body: 'internal\r\rtext\nend\r' },
    ]);

    const serialized = expectRoundTrip(original);
    expect(serialized).toContain('first\r\r\n\n<!-- cc:user');
    expect(serialized).toContain('second\r\r\r\n\n<!-- cc:user');
    expect(serialized).toContain('internal\r\rtext\nend\r\r\n');
  });

  it('INV-09: round-trips delimiter-like lines adjacent to CR content', () => {
    const original = conversation([
      { type: 'user', id: USER_ID, body: '<!-- cc:user id=x -->\r' },
      { type: 'user', id: ID, body: '\\<!-- cc:tool\r\r' },
      { type: 'user', id: ASSISTANT_ID, body: '\\\\  <!-- cc:reasoning\rmore' },
    ]);

    const serialized = expectRoundTrip(original);
    expect(serialized).toContain('\\<!-- cc:user id=x -->\r\r\n\n');
    expect(serialized).toContain('\\\\<!-- cc:tool\r\r\r\n');
  });

  it('INV-09: keeps raw CRLF normalization distinct from decoder CR stuffing', () => {
    const delimiter = `<!-- cc:user id=${USER_ID} -->`;
    const raw = parseConversation(`${frontMatter()}\n${delimiter}\na\r\nb\r\n`);
    expect(raw.ok).toBe(true);
    if (raw.ok) expect(raw.value.messages[0]?.body).toBe('a\nb');

    const stuffedSource = `${frontMatter()}\n${delimiter}\na\r\r\n`;
    const stuffed = parseConversation(stuffedSource);
    expect(stuffed.ok).toBe(true);
    if (stuffed.ok) {
      expect(stuffed.value.messages[0]?.body).toBe('a\r');
      expect(serializeConversation(stuffed.value)).toBe(stuffedSource);
    }
  });

  it('INV-09: escapes delimiter-like body lines with exactly one backslash', () => {
    const original = conversation([
      {
        type: 'user',
        id: USER_ID,
        body: '<!-- cc:user id=x -->\n\\<!-- cc:user id=x -->\n\\\\  <!-- cc:tool',
      },
    ]);
    const serialized = serializeConversation(original);
    const parsed = parseConversation(serialized);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.messages[0]?.body).toBe(original.messages[0]?.body);
  });

  it('INV-09: derives a word-boundary title without a model call', () => {
    expect(titleFromFirstUserMessage('one two three')).toBe('one two three');
    expect(titleFromFirstUserMessage(`${'word '.repeat(20)}end`).length).toBeLessThanOrEqual(60);
    expect(titleFromFirstUserMessage('a\nb')).toBe('a b');
  });
});

describe('canonical body normalization', () => {
  it.each([
    ['a\n', 'a'],
    ['a\n\n', 'a'],
    ['\n\na\n\n', 'a'],
    ['a\r\nb', 'a\nb'],
    ['a\rb', 'a\rb'],
    ['a\r', 'a\r'],
    ['\r', '\r'],
    ['\n \n', ' '],
    ['\n \n\nx', ' \n\nx'],
    ['a\n \n', 'a\n '],
  ])('normalizes raw input %j to the valid model', (input, expected) => {
    expect(normalizeCanonicalBody(input)).toBe(expected);
    expect(canonicalBodyError(normalizeCanonicalBody(input))).toBeNull();
  });

  it('handles split CRLF, split surrogate pairs, and internal pending breaks', () => {
    const crlf = new CanonicalBodyNormalizer();
    crlf.push('a\r').push('\nb');
    expect(crlf.end()).toBe('a\nb');
    const surrogate = new CanonicalBodyNormalizer();
    surrogate.push('\ud83d').push('\ude00');
    expect(surrogate.end()).toBe('😀');
    const deltas = new CanonicalBodyNormalizer();
    deltas.push('a').push('\n\n').push('b');
    expect(deltas.end()).toBe('a\n\nb');
  });

  it.each(['\ud800', '\udc00', 'a\ud800b'])(
    'rejects unpaired user/assistant body surrogates independently of attributes: %j',
    (body) => {
      expect(() => normalizeCanonicalBody(body)).toThrow(/surrogate/i);
      for (const delimiter of [
        `<!-- cc:user id=${USER_ID} -->`,
        `<!-- cc:assistant id=${ASSISTANT_ID} status=complete -->`,
      ]) {
        const result = parseConversation(`${frontMatter()}\n${delimiter}\n${body}\n`);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toMatch(/Unicode-scalar/);
      }
    },
  );

  it('does not confuse raw normalization with valid-model round trips', () => {
    expect(validateCanonicalBody('a\n')).toBe(false);
    expect(normalizeCanonicalBody('a\n')).toBe('a');
    expect(validateCanonicalBody('a')).toBe(true);
  });
});

describe('delimiter and front-matter grammar', () => {
  it.each([
    ['unknown key', `<!-- cc:user id=${USER_ID} nope=x -->`],
    ['duplicate key', `<!-- cc:user id=${USER_ID} id=${USER_ID} -->`],
    ['wrong type key', `<!-- cc:system id=${ID} status=complete -->`],
    [
      'tool legacy key',
      `<!-- cc:tool id=${TOOL_ID} assistantId=${ASSISTANT_ID} callId="c" name="n" arguments="{}" status=complete provider="x" -->`,
    ],
    [
      'missing tool key',
      `<!-- cc:tool id=${TOOL_ID} assistantId=${ASSISTANT_ID} callId="c" name="n" status=complete -->`,
    ],
    ['bad status', `<!-- cc:assistant id=${ASSISTANT_ID} status=pending -->`],
    ['bad uuid', '<!-- cc:user id=NOT-A-UUID -->'],
    ['unbalanced quote', `<!-- cc:user id="${USER_ID} -->`],
    ['trailing text', `<!-- cc:user id=${USER_ID} --> nope`],
    ['bad bare', `<!-- cc:user id=${USER_ID} attachments=abc! -->`],
  ])('rejects %s as malformed with a line number', (_label, delimiter) => {
    const result = parseConversation(`${frontMatter()}\n${delimiter}\nbody\n`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.line).toBeGreaterThan(0);
  });

  it('recognizes --> only outside quoted values', () => {
    const value = conversation([
      {
        type: 'assistant',
        id: ASSISTANT_ID,
        body: 'x',
        status: 'complete',
        provider: 'raw --> < &',
        model: 'm',
      },
    ]);
    const serialized = serializeConversation(value);
    expect(serialized).not.toContain('provider="raw -->');
    expect(parseConversation(serialized).ok).toBe(true);
    const handWritten = `${frontMatter()}\n<!-- cc:assistant model="m" provider="raw --> < &" status=complete id=${ASSISTANT_ID} -->\nx\n`;
    expect(parseConversation(handWritten).ok).toBe(true);
  });

  it.each([
    ['unknown', frontMatter().replace('updatedAt:', 'extra: 1\nupdatedAt:')],
    ['missing', frontMatter().replace(/updatedAt:.*\n/, '')],
    [
      'reordered',
      `---\ntitle: "New conversation"\nformatVersion: 1\ncreatedAt: "${STAMP}"\nupdatedAt: "${STAMP}"\n---\n`,
    ],
    ['duplicate', frontMatter().replace('title:', 'formatVersion: 1\ntitle:')],
    ['version', frontMatter({ formatVersion: 2 as 1 })],
    ['float version', frontMatter().replace('formatVersion: 1', 'formatVersion: 1.0')],
    ['bad timestamp', frontMatter({ createdAt: 'yesterday' })],
    ['empty title', frontMatter({ title: '' })],
  ])('rejects %s front matter', (_label, source) => {
    expect(parseConversation(source).ok).toBe(false);
  });

  it('requires reasoning/assistant adjacency and valid tool parent grouping', () => {
    const reasoningFirst = conversation([
      { type: 'reasoning', id: ASSISTANT_ID, body: 'r' },
      { type: 'user', id: USER_ID, body: 'u' },
      { type: 'assistant', id: ASSISTANT_ID, body: 'a', status: 'complete' },
    ]);
    expect(() => serializeConversation(reasoningFirst)).toThrow(/immediately/i);
    const orphanTool = conversation([
      {
        type: 'tool',
        id: TOOL_ID,
        assistantId: ASSISTANT_ID,
        callId: 'c',
        name: 'n',
        arguments: '{}',
        status: 'complete',
        body: '',
      },
    ]);
    expect(() => serializeConversation(orphanTool)).toThrow(/parent|group/i);
  });

  it('accepts repeated call ids in different parent scopes but rejects duplicates in one scope', () => {
    const otherAssistant = '66666666-6666-6666-6666-666666666666';
    const tool = (id: string, assistantId: string): ConversationBlock => ({
      type: 'tool',
      id,
      assistantId,
      callId: 'same',
      name: 'n',
      arguments: '{}',
      status: 'complete',
      body: '',
    });
    const valid = conversation([
      tool(TOOL_ID, ASSISTANT_ID),
      { type: 'assistant', id: ASSISTANT_ID, body: 'a', status: 'complete' },
      tool('77777777-7777-7777-7777-777777777777', otherAssistant),
      { type: 'assistant', id: otherAssistant, body: 'b', status: 'complete' },
    ]);
    expect(parseConversation(serializeConversation(valid)).ok).toBe(true);
    const invalid = conversation([
      tool(TOOL_ID, ASSISTANT_ID),
      tool('77777777-7777-7777-7777-777777777777', ASSISTANT_ID),
      { type: 'assistant', id: ASSISTANT_ID, body: 'a', status: 'complete' },
    ]);
    expect(() => serializeConversation(invalid)).toThrow(/duplicate/i);
  });
});

describe('tool decoded-domain and JSON arguments', () => {
  it.each([
    ['duplicate root keys', '{"a":1,"a":2}'],
    ['duplicate nested keys', '{"a":{"b":1,"b":2}}'],
    ['non-finite number', '{"a":1e400}'],
    ['array top level', '[]'],
    ['null top level', 'null'],
    ['unpaired key', '{"\\ud800":1}'],
    ['unpaired value', '{"a":"\\ud800"}'],
  ])('rejects %s', (_label, args) => {
    expect(validateToolArguments(args)).toBe(false);
    expect(toolArgumentsError(args)).not.toBeNull();
  });

  it('preserves inner JSON text, -0, rounded integers, and distinct Unicode forms', () => {
    const args = '{ "a": -0, "b": 1.2300, "é": 1, "e\\u0301": 2 }';
    expect(validateToolArguments(args)).toBe(true);
    const original = conversation([
      {
        type: 'tool',
        id: TOOL_ID,
        assistantId: ASSISTANT_ID,
        callId: 'call\u002d01',
        name: 'n',
        arguments: args,
        status: 'complete',
        body: '',
      },
      { type: 'assistant', id: ASSISTANT_ID, body: 'a', status: 'complete' },
    ]);
    const parsed = parseConversation(serializeConversation(original));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.messages[0]).toMatchObject({ arguments: args });
  });

  it('rejects tool-owned surrogates and line breaks but not legacy provider/model', () => {
    const base = {
      type: 'tool',
      id: TOOL_ID,
      assistantId: ASSISTANT_ID,
      callId: 'c',
      name: 'n',
      arguments: '{}',
      status: 'complete',
      body: '',
    } as const;
    expect(() =>
      serializeConversation(
        conversation([
          { ...base, callId: '\ud800' },
          { type: 'assistant', id: ASSISTANT_ID, body: 'a', status: 'complete' },
        ]),
      ),
    ).toThrow(/surrogate/i);
    expect(() =>
      serializeConversation(
        conversation([
          { ...base, name: 'a\nb' },
          { type: 'assistant', id: ASSISTANT_ID, body: 'a', status: 'complete' },
        ]),
      ),
    ).toThrow(/line breaks/i);
  });
});
