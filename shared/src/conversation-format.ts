import { isMap, isScalar, parseDocument } from 'yaml';

import {
  CONVERSATION_FORMAT_VERSION,
  type AssistantBlock,
  type Conversation,
  type ConversationBlock,
  type ConversationBlockStatus,
  type ToolBlock,
} from './conversation';

export { isCanonicalUuid } from './conversation';

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const BLOCK_STATUSES: readonly ConversationBlockStatus[] = [
  'complete',
  'cancelled',
  'failed',
  'timed_out',
  'interrupted',
];

const BLOCK_TYPES = new Set(['system', 'user', 'reasoning', 'assistant', 'tool']);
const ATTRIBUTE_KEYS = new Set([
  'id',
  'status',
  'provider',
  'model',
  'attachments',
  'assistantId',
  'callId',
  'name',
  'arguments',
]);
const FRONT_MATTER_KEYS = ['formatVersion', 'title', 'createdAt', 'updatedAt'] as const;
const LINE_BREAK_PATTERN = /[\n\r\u0085\u2028\u2029]/u;
const DELIMITER_LIKE = /^[ \t]*<!--[ \t]*cc:/;
const ESCAPED_DELIMITER_LIKE = /^\\+[ \t]*<!--[ \t]*cc:/;
const SERIALIZER_DELIMITER_LIKE = /^\\*[ \t]*<!--[ \t]*cc:/;

export interface ParseSuccess {
  ok: true;
  value: Conversation;
}

export interface ParseFailure {
  ok: false;
  malformed: true;
  reason: string;
  line: number;
}

export type ConversationParseResult = ParseSuccess | ParseFailure;

export class ConversationFormatError extends Error {
  readonly line: number;

  constructor(reason: string, line = 1) {
    super(reason);
    this.name = 'ConversationFormatError';
    this.line = line;
  }
}

function failure(reason: string, line: number): ParseFailure {
  return { ok: false, malformed: true, reason, line: Math.max(1, line) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codePointLength(value: string): number {
  return [...value].length;
}

/** True only for UTF-16 strings that contain no unpaired surrogate. */
export function isUnicodeScalarString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function hasLineBreak(value: string): boolean {
  return LINE_BREAK_PATTERN.test(value);
}

export function isValidTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !TIMESTAMP_PATTERN.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export function isValidTitle(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    codePointLength(value) >= 1 &&
    codePointLength(value) <= 200 &&
    !hasLineBreak(value) &&
    isUnicodeScalarString(value)
  );
}

export function toolNameError(value: unknown): string | null {
  if (!isUnicodeScalarString(value)) return 'Tool name contains an unpaired surrogate';
  if (codePointLength(value) < 1 || codePointLength(value) > 100) {
    return 'Tool name must contain 1–100 Unicode code points';
  }
  if (hasLineBreak(value)) return 'Tool name must not contain line breaks';
  return null;
}

export function validateToolName(value: unknown): value is string {
  return toolNameError(value) === null;
}

export function toolCallIdError(value: unknown): string | null {
  if (!isUnicodeScalarString(value)) return 'Tool call id contains an unpaired surrogate';
  if (codePointLength(value) < 1 || codePointLength(value) > 200) {
    return 'Tool call id must contain 1–200 Unicode code points';
  }
  if (hasLineBreak(value)) return 'Tool call id must not contain line breaks';
  return null;
}

export function validateToolCallId(value: unknown): value is string {
  return toolCallIdError(value) === null;
}

/**
 * A small strict JSON scanner used in addition to JSON.parse.  JSON.parse is
 * authoritative for ECMAScript syntax; this scan retains duplicate-key and
 * decoded-surrogate evidence that JSON.parse otherwise discards.
 */
class StrictJsonScanner {
  private position = 0;

  constructor(private readonly text: string) {}

  scan(): void {
    this.skipWhitespace();
    this.scanValue();
    this.skipWhitespace();
    if (this.position !== this.text.length) this.fail('Unexpected trailing JSON text');
  }

  private fail(message: string): never {
    throw new ConversationFormatError(message);
  }

  private skipWhitespace(): void {
    while (this.position < this.text.length && /[ \t\n\r]/.test(this.text[this.position] ?? '')) {
      this.position += 1;
    }
  }

  private scanValue(): void {
    this.skipWhitespace();
    const character = this.text[this.position];
    if (character === '{') {
      this.scanObject();
      return;
    }
    if (character === '[') {
      this.scanArray();
      return;
    }
    if (character === '"') {
      this.scanString();
      return;
    }
    if (this.text.startsWith('true', this.position)) {
      this.position += 4;
      return;
    }
    if (this.text.startsWith('false', this.position)) {
      this.position += 5;
      return;
    }
    if (this.text.startsWith('null', this.position)) {
      this.position += 4;
      return;
    }
    this.scanNumber();
  }

  private scanObject(): void {
    this.position += 1;
    this.skipWhitespace();
    const keys = new Set<string>();
    if (this.text[this.position] === '}') {
      this.position += 1;
      return;
    }
    while (this.position < this.text.length) {
      this.skipWhitespace();
      if (this.text[this.position] !== '"') this.fail('Object key must be a JSON string');
      const key = this.scanString();
      if (keys.has(key)) this.fail('Duplicate decoded JSON object key');
      keys.add(key);
      this.skipWhitespace();
      if (this.text[this.position] !== ':') this.fail('Expected colon after object key');
      this.position += 1;
      this.scanValue();
      this.skipWhitespace();
      const separator = this.text[this.position];
      if (separator === '}') {
        this.position += 1;
        return;
      }
      if (separator !== ',') this.fail('Expected comma in object');
      this.position += 1;
    }
    this.fail('Unterminated object');
  }

  private scanArray(): void {
    this.position += 1;
    this.skipWhitespace();
    if (this.text[this.position] === ']') {
      this.position += 1;
      return;
    }
    while (this.position < this.text.length) {
      this.scanValue();
      this.skipWhitespace();
      const separator = this.text[this.position];
      if (separator === ']') {
        this.position += 1;
        return;
      }
      if (separator !== ',') this.fail('Expected comma in array');
      this.position += 1;
    }
    this.fail('Unterminated array');
  }

  private scanString(): string {
    const start = this.position;
    this.position += 1;
    while (this.position < this.text.length) {
      const character = this.text[this.position];
      const code = this.text.charCodeAt(this.position);
      if (character === '"') {
        this.position += 1;
        const raw = this.text.slice(start, this.position);
        let decoded: unknown;
        try {
          decoded = JSON.parse(raw) as unknown;
        } catch {
          this.fail('Invalid JSON string');
        }
        if (!isUnicodeScalarString(decoded)) {
          this.fail('JSON string contains an unpaired surrogate');
        }
        return decoded;
      }
      if (code <= 0x1f) this.fail('Unescaped control character in JSON string');
      if (character === '\\') {
        this.position += 2;
      } else {
        this.position += 1;
      }
    }
    this.fail('Unterminated JSON string');
  }

  private scanNumber(): void {
    const rest = this.text.slice(this.position);
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
    if (match === null) this.fail('Invalid JSON value');
    const token = match[0];
    this.position += token.length;
    const value = Number(token);
    if (!Number.isFinite(value)) this.fail('JSON number must be finite');
    const next = this.text[this.position];
    if (next !== undefined && !/[\s,\]}:]/.test(next)) {
      this.fail('Invalid character after JSON number');
    }
  }
}

export function strictJsonTextError(value: unknown): string | null {
  if (!isUnicodeScalarString(value)) return 'JSON text must be Unicode-scalar text';
  try {
    JSON.parse(value) as unknown;
    new StrictJsonScanner(value).scan();
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid JSON text';
  }
  return null;
}

export function toolArgumentsError(value: unknown): string | null {
  if (!isUnicodeScalarString(value)) return 'Tool arguments must be Unicode-scalar text';
  const length = codePointLength(value);
  if (length < 1 || length > 8000) {
    return 'Tool arguments must contain 1–8000 Unicode code points';
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return 'Tool arguments must be valid JSON';
  }
  if (!isRecord(parsed)) return 'Tool arguments must be a non-null, non-array object';
  try {
    new StrictJsonScanner(value).scan();
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid tool arguments';
  }
  return null;
}

export function validateToolArguments(value: unknown): value is string {
  return toolArgumentsError(value) === null;
}

/** JSON.stringify plus the mandatory outer delimiter-safe replacements. */
export function emitQuotedValue(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

export function escapeCanonicalBodyLine(line: string): string {
  return SERIALIZER_DELIMITER_LIKE.test(line) ? `\\${line}` : line;
}

export function unescapeCanonicalBodyLine(line: string): string {
  return ESCAPED_DELIMITER_LIKE.test(line) ? line.slice(1) : line;
}

export function canonicalBodyError(value: unknown): string | null {
  if (!isUnicodeScalarString(value)) return 'Body must be Unicode-scalar text';
  if (value.length > 0 && (value.startsWith('\n') || value.endsWith('\n'))) {
    return 'Body must not have leading/trailing empty lines or a terminal LF';
  }
  // CRLF is a raw-input line ending, not a canonical-model separator.  A CR
  // immediately before an LF therefore is not a *lone* CR in the model.
  if (value.includes('\r\n')) return 'Body contains CRLF instead of a lone CR and LF';
  return null;
}

export function validateCanonicalBody(value: unknown): value is string {
  return canonicalBodyError(value) === null;
}

/**
 * Streaming raw-input to canonical-body normalization (contracts §3.5).
 * Push may be called with arbitrary split deltas; end is terminal and returns
 * the one canonical model.  A high surrogate or CR at a delta boundary is
 * held until the next delta rather than being emitted prematurely.
 */
export class CanonicalBodyNormalizer {
  private output = '';
  private seenContent = false;
  private pendingBreaks = '';
  private heldCr = false;
  private heldHighSurrogate: string | null = null;
  private ended = false;

  push(delta: string): this {
    if (this.ended) throw new ConversationFormatError('Cannot push after terminal normalization');
    if (typeof delta !== 'string') throw new ConversationFormatError('Body delta must be a string');
    const previous = {
      output: this.output,
      seenContent: this.seenContent,
      pendingBreaks: this.pendingBreaks,
      heldCr: this.heldCr,
      heldHighSurrogate: this.heldHighSurrogate,
    };
    try {
      let input = delta;
      if (input.length === 0) return this;
      if (this.heldHighSurrogate !== null) {
        const high = this.heldHighSurrogate;
        this.heldHighSurrogate = null;
        const first = input.charCodeAt(0);
        if (!(first >= 0xdc00 && first <= 0xdfff)) {
          throw new ConversationFormatError('Body contains an unpaired surrogate');
        }
        input = high + input;
      }

      for (let index = 0; index < input.length; index += 1) {
        const code = input.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = input.charCodeAt(index + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            const pair = (input[index] ?? '') + (input[index + 1] ?? '');
            index += 1;
            this.processCharacter(pair);
          } else if (index === input.length - 1) {
            this.heldHighSurrogate = input[index] ?? null;
          } else {
            throw new ConversationFormatError('Body contains an unpaired surrogate');
          }
          continue;
        }
        if (code >= 0xdc00 && code <= 0xdfff) {
          throw new ConversationFormatError('Body contains an unpaired surrogate');
        }
        this.processCharacter(input[index] ?? '');
      }
      return this;
    } catch (error) {
      // A delta is atomic with respect to the emitted canonical prefix. In
      // particular, valid text before a late unpaired surrogate is rolled back.
      this.output = previous.output;
      this.seenContent = previous.seenContent;
      this.pendingBreaks = previous.pendingBreaks;
      this.heldCr = previous.heldCr;
      this.heldHighSurrogate = previous.heldHighSurrogate;
      throw error;
    }
  }

  /** Current normalized prefix; pending trailing breaks remain unemitted. */
  current(): string {
    return this.output;
  }

  end(): string {
    if (this.ended) return this.output;
    this.ended = true;
    if (this.heldHighSurrogate !== null) {
      throw new ConversationFormatError('Body contains an unpaired surrogate');
    }
    if (this.heldCr) {
      this.heldCr = false;
      // At EOF a held CR is content, not another possible CRLF pair.
      this.processContent('\r');
    }
    // Trailing normalized breaks are not part of the canonical body model.
    this.pendingBreaks = '';
    return this.output;
  }

  private processCharacter(character: string): void {
    if (this.heldCr) {
      this.heldCr = false;
      if (character === '\n') {
        this.processLf();
        return;
      }
      this.processContent('\r');
    }
    if (character === '\r') {
      this.heldCr = true;
      return;
    }
    if (character === '\n') {
      this.processLf();
      return;
    }
    this.processContent(character);
  }

  private processLf(): void {
    if (this.seenContent) this.pendingBreaks += '\n';
  }

  private processContent(character: string): void {
    if (this.seenContent) {
      this.output += this.pendingBreaks;
    }
    this.pendingBreaks = '';
    this.seenContent = true;
    this.output += character;
  }
}

export function normalizeCanonicalBody(input: string): string {
  const normalizer = new CanonicalBodyNormalizer();
  normalizer.push(input);
  return normalizer.end();
}

interface Attribute {
  key: string;
  value: string;
}

interface ParsedDelimiter {
  type: string;
  attributes: Map<string, Attribute>;
}

function skipWs(line: string, position: number): number {
  let next = position;
  while (next < line.length && (line[next] === ' ' || line[next] === '\t')) next += 1;
  return next;
}

function parseQuotedAttribute(line: string, start: number): { value: string; end: number } {
  let position = start + 1;
  while (position < line.length) {
    const character = line[position];
    if (character === '\\') {
      position += 2;
      continue;
    }
    if (character === '"') {
      const end = position + 1;
      const raw = line.slice(start, end);
      try {
        const value = JSON.parse(raw) as unknown;
        if (typeof value !== 'string') throw new Error('not a string');
        return { value, end };
      } catch {
        throw new ConversationFormatError('Invalid quoted attribute');
      }
    }
    if ((line.charCodeAt(position) ?? 0) <= 0x1f) {
      throw new ConversationFormatError('Invalid control character in quoted attribute');
    }
    position += 1;
  }
  throw new ConversationFormatError('Unbalanced quoted attribute');
}

function parseDelimiter(line: string): ParsedDelimiter {
  let position = skipWs(line, 0);
  if (!line.startsWith('<!--', position)) throw new ConversationFormatError('Invalid delimiter');
  position += 4;
  position = skipWs(line, position);
  if (!line.startsWith('cc:', position)) throw new ConversationFormatError('Invalid delimiter');
  position += 3;
  const typeStart = position;
  while (position < line.length && /[a-z]/.test(line[position] ?? '')) position += 1;
  const type = line.slice(typeStart, position);
  if (!BLOCK_TYPES.has(type)) throw new ConversationFormatError('Unknown block type');
  const attributes = new Map<string, Attribute>();

  while (position < line.length) {
    const beforeWs = position;
    position = skipWs(line, position);
    const hadWs = position > beforeWs;
    if (line.startsWith('-->', position)) {
      position += 3;
      position = skipWs(line, position);
      if (position !== line.length) {
        throw new ConversationFormatError('Trailing text after delimiter');
      }
      return { type, attributes };
    }
    if (!hadWs) throw new ConversationFormatError('Attributes require separating whitespace');
    const keyStart = position;
    while (
      position < line.length &&
      line[position] !== '=' &&
      line[position] !== ' ' &&
      line[position] !== '\t'
    ) {
      position += 1;
    }
    const key = line.slice(keyStart, position);
    if (!ATTRIBUTE_KEYS.has(key) || line[position] !== '=') {
      throw new ConversationFormatError('Unknown or malformed attribute');
    }
    if (attributes.has(key)) throw new ConversationFormatError('Duplicate attribute');
    position += 1;
    let value: string;
    if (line[position] === '"') {
      const quoted = parseQuotedAttribute(line, position);
      value = quoted.value;
      position = quoted.end;
    } else {
      const valueStart = position;
      while (position < line.length && /[A-Za-z0-9._-]/.test(line[position] ?? '')) {
        position += 1;
      }
      if (position === valueStart) throw new ConversationFormatError('Invalid bare attribute');
      value = line.slice(valueStart, position);
    }
    attributes.set(key, { key, value });
  }
  throw new ConversationFormatError('Unterminated delimiter');
}

function requiredAttribute(attributes: Map<string, Attribute>, key: string): string {
  const value = attributes.get(key)?.value;
  if (value === undefined) throw new ConversationFormatError(`Missing ${key} attribute`);
  return value;
}

function assertAllowedAttributes(
  attributes: Map<string, Attribute>,
  allowed: readonly string[],
  required: readonly string[],
): void {
  for (const key of attributes.keys()) {
    if (!allowed.includes(key))
      throw new ConversationFormatError(`Attribute ${key} is not allowed`);
  }
  for (const key of required) requiredAttribute(attributes, key);
}

function parseStatus(value: string): ConversationBlockStatus {
  if (!BLOCK_STATUSES.includes(value as ConversationBlockStatus)) {
    throw new ConversationFormatError('Invalid block status');
  }
  return value as ConversationBlockStatus;
}

function parseId(value: string): string {
  if (!UUID_PATTERN.test(value)) throw new ConversationFormatError('Invalid canonical UUID');
  return value;
}

function blockFromDelimiter(delimiter: ParsedDelimiter, body: string): ConversationBlock {
  const { type, attributes } = delimiter;
  const id = parseId(requiredAttribute(attributes, 'id'));
  const bodyError = canonicalBodyError(body);
  if (bodyError !== null) throw new ConversationFormatError(bodyError);
  switch (type) {
    case 'system':
      assertAllowedAttributes(attributes, ['id'], ['id']);
      return { type: 'system', id, body };
    case 'user': {
      assertAllowedAttributes(attributes, ['id', 'attachments'], ['id']);
      const attachmentsValue = attributes.get('attachments')?.value;
      if (attachmentsValue === undefined) return { type: 'user', id, body };
      const attachments = attachmentsValue.split(',');
      if (
        attachments.length < 1 ||
        attachments.length > 10 ||
        attachments.some((attachment) => !UUID_PATTERN.test(attachment))
      ) {
        throw new ConversationFormatError('Invalid attachments attribute');
      }
      return { type: 'user', id, body, attachments };
    }
    case 'reasoning':
      assertAllowedAttributes(attributes, ['id'], ['id']);
      return { type: 'reasoning', id, body };
    case 'assistant': {
      assertAllowedAttributes(attributes, ['id', 'status', 'provider', 'model'], ['id', 'status']);
      const block: AssistantBlock = {
        type: 'assistant',
        id,
        body,
        status: parseStatus(requiredAttribute(attributes, 'status')),
      };
      const provider = attributes.get('provider')?.value;
      const model = attributes.get('model')?.value;
      // Deliberately no scalar/line-break/length validation here: these are
      // legacy opaque v1 JSON strings, including escaped lone surrogates.
      if (provider !== undefined) block.provider = provider;
      if (model !== undefined) block.model = model;
      return block;
    }
    case 'tool': {
      assertAllowedAttributes(
        attributes,
        ['id', 'assistantId', 'callId', 'name', 'arguments', 'status'],
        ['id', 'assistantId', 'callId', 'name', 'arguments', 'status'],
      );
      const callId = requiredAttribute(attributes, 'callId');
      const name = requiredAttribute(attributes, 'name');
      const args = requiredAttribute(attributes, 'arguments');
      const callIdError = toolCallIdError(callId);
      const nameError = toolNameError(name);
      const argumentsError = toolArgumentsError(args);
      if (callIdError !== null) throw new ConversationFormatError(callIdError);
      if (nameError !== null) throw new ConversationFormatError(nameError);
      if (argumentsError !== null) throw new ConversationFormatError(argumentsError);
      const block: ToolBlock = {
        type: 'tool',
        id,
        body,
        assistantId: parseId(requiredAttribute(attributes, 'assistantId')),
        callId,
        name,
        arguments: args,
        status: parseStatus(requiredAttribute(attributes, 'status')),
      };
      return block;
    }
    default:
      throw new ConversationFormatError('Unknown block type');
  }
}

export interface FrontMatter {
  title: string;
  createdAt: string;
  updatedAt: string;
}

function frontMatterError(reason: string): never {
  throw new ConversationFormatError(reason);
}

export function parseFrontMatter(source: string): FrontMatter {
  let document: ReturnType<typeof parseDocument>;
  try {
    document = parseDocument(source, { schema: 'core', uniqueKeys: false, strict: true });
  } catch (error) {
    frontMatterError(error instanceof Error ? error.message : 'Invalid YAML front matter');
  }
  if (document.errors.length > 0) frontMatterError('Invalid YAML front matter');
  if (!isMap(document.contents) || document.contents.items.length !== FRONT_MATTER_KEYS.length) {
    frontMatterError('Front matter must contain exactly four keys');
  }
  const values: unknown[] = [];
  for (let index = 0; index < FRONT_MATTER_KEYS.length; index += 1) {
    const pair = document.contents.items[index];
    if (pair === undefined || !isScalar(pair.key) || pair.key.value !== FRONT_MATTER_KEYS[index]) {
      frontMatterError('Front matter keys are missing, duplicate, extra, or reordered');
    }
    if (!isScalar(pair.value)) frontMatterError('Front matter values must be scalar');
    values.push(pair.value.value);
  }
  const versionScalar = document.contents.items[0]?.value;
  if (
    values[0] !== 1 ||
    !isScalar(versionScalar) ||
    versionScalar.type !== 'PLAIN' ||
    !/^[+-]?\d+$/.test(versionScalar.source ?? '')
  ) {
    frontMatterError('formatVersion must be the integer 1');
  }
  if (!isValidTitle(values[1])) frontMatterError('Invalid conversation title');
  if (!isValidTimestamp(values[2]) || !isValidTimestamp(values[3])) {
    frontMatterError('Invalid conversation timestamp');
  }
  return {
    title: values[1] as string,
    createdAt: values[2] as string,
    updatedAt: values[3] as string,
  };
}

function validateGrouping(messages: readonly ConversationBlock[]): void {
  const ids = new Map<string, ConversationBlock[]>();
  for (const message of messages) {
    const existing = ids.get(message.id) ?? [];
    existing.push(message);
    ids.set(message.id, existing);
  }
  for (const [id, blocks] of ids) {
    const allowedShared =
      blocks.length === 2 &&
      blocks.some((block) => block.type === 'reasoning') &&
      blocks.some((block) => block.type === 'assistant');
    if (blocks.length > 1 && !allowedShared) {
      throw new ConversationFormatError(`Duplicate block id ${id}`);
    }
  }

  const callIds = new Map<string, Set<string>>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message === undefined) continue;
    if (message.type === 'reasoning') {
      const next = messages[index + 1];
      if (next?.type !== 'assistant' || next.id !== message.id) {
        throw new ConversationFormatError('Reasoning must immediately precede its assistant');
      }
    }
    if (message.type !== 'tool') continue;
    if (index > 0 && messages[index - 1]?.type === 'tool') continue;
    let cursor = index;
    const group: ToolBlock[] = [];
    while (messages[cursor]?.type === 'tool') {
      const tool = messages[cursor] as ToolBlock;
      if (tool.assistantId !== message.assistantId) {
        throw new ConversationFormatError('Tool group has mixed assistant ids');
      }
      group.push(tool);
      cursor += 1;
    }
    let parent = messages[cursor];
    if (parent?.type === 'reasoning') {
      const assistant = messages[cursor + 1];
      if (assistant?.type !== 'assistant' || assistant.id !== parent.id) {
        throw new ConversationFormatError('Tool group has an invalid reasoning parent');
      }
      parent = assistant;
    }
    if (parent?.type !== 'assistant' || parent.id !== message.assistantId) {
      throw new ConversationFormatError('Tool group must immediately precede its parent assistant');
    }
    const scoped = callIds.get(message.assistantId) ?? new Set<string>();
    for (const tool of group) {
      if (scoped.has(tool.callId)) {
        throw new ConversationFormatError('Duplicate tool call id within assistant scope');
      }
      scoped.add(tool.callId);
    }
    callIds.set(message.assistantId, scoped);
  }
}

function validateBlockShape(block: ConversationBlock): void {
  if (!isRecord(block) || !BLOCK_TYPES.has(block.type)) {
    throw new ConversationFormatError('Invalid conversation block');
  }
  parseId(block.id);
  const bodyError = canonicalBodyError(block.body);
  if (bodyError !== null) throw new ConversationFormatError(bodyError);
  const common = ['type', 'id', 'body'];
  let allowed: string[];
  let required: string[];
  switch (block.type) {
    case 'system':
    case 'reasoning':
      allowed = common;
      required = common;
      break;
    case 'user':
      allowed = [...common, 'attachments'];
      required = common;
      if (block.attachments !== undefined) {
        if (
          !Array.isArray(block.attachments) ||
          block.attachments.length < 1 ||
          block.attachments.length > 10 ||
          block.attachments.some((id) => !UUID_PATTERN.test(id))
        ) {
          throw new ConversationFormatError('Invalid attachments');
        }
      }
      break;
    case 'assistant':
      allowed = [...common, 'status', 'provider', 'model'];
      required = [...common, 'status'];
      parseStatus(block.status);
      if (block.provider !== undefined && typeof block.provider !== 'string') {
        throw new ConversationFormatError('Invalid legacy provider');
      }
      if (block.model !== undefined && typeof block.model !== 'string') {
        throw new ConversationFormatError('Invalid legacy model');
      }
      break;
    case 'tool': {
      allowed = [...common, 'assistantId', 'callId', 'name', 'arguments', 'status'];
      required = allowed;
      parseId(block.assistantId);
      parseStatus(block.status);
      const callIdError = toolCallIdError(block.callId);
      const nameError = toolNameError(block.name);
      const argumentsError = toolArgumentsError(block.arguments);
      if (callIdError !== null) throw new ConversationFormatError(callIdError);
      if (nameError !== null) throw new ConversationFormatError(nameError);
      if (argumentsError !== null) throw new ConversationFormatError(argumentsError);
      break;
    }
  }
  const keys = Object.keys(block);
  if (
    keys.some((key) => !allowed.includes(key)) ||
    required.some((key) => !Object.prototype.hasOwnProperty.call(block, key))
  ) {
    throw new ConversationFormatError('Block has missing or unknown fields');
  }
}

export function validateConversation(value: unknown): asserts value is Conversation {
  if (!isRecord(value) || value.formatVersion !== CONVERSATION_FORMAT_VERSION) {
    throw new ConversationFormatError('Unsupported conversation formatVersion');
  }
  const keys = Object.keys(value);
  if (
    keys.length !== 5 ||
    ['formatVersion', 'title', 'createdAt', 'updatedAt', 'messages'].some(
      (key) => !Object.prototype.hasOwnProperty.call(value, key),
    )
  ) {
    throw new ConversationFormatError('Conversation model has missing or unknown fields');
  }
  if (!isValidTitle(value.title)) throw new ConversationFormatError('Invalid conversation title');
  if (!isValidTimestamp(value.createdAt) || !isValidTimestamp(value.updatedAt)) {
    throw new ConversationFormatError('Invalid conversation timestamp');
  }
  if (!Array.isArray(value.messages))
    throw new ConversationFormatError('Messages must be an array');
  for (const message of value.messages) validateBlockShape(message as ConversationBlock);
  validateGrouping(value.messages as ConversationBlock[]);
}

function delimiterFor(block: ConversationBlock): string {
  const attributes: string[] = [`id=${block.id}`];
  switch (block.type) {
    case 'system':
    case 'reasoning':
      break;
    case 'user':
      if (block.attachments !== undefined) {
        attributes.push(`attachments=${emitQuotedValue(block.attachments.join(','))}`);
      }
      break;
    case 'assistant':
      attributes.push(`status=${block.status}`);
      if (block.provider !== undefined)
        attributes.push(`provider=${emitQuotedValue(block.provider)}`);
      if (block.model !== undefined) attributes.push(`model=${emitQuotedValue(block.model)}`);
      break;
    case 'tool':
      attributes.push(
        `assistantId=${block.assistantId}`,
        `callId=${emitQuotedValue(block.callId)}`,
        `name=${emitQuotedValue(block.name)}`,
        `arguments=${emitQuotedValue(block.arguments)}`,
        `status=${block.status}`,
      );
      break;
  }
  return `<!-- cc:${block.type} ${attributes.join(' ')} -->`;
}

/** Pure canonical serializer.  It performs no I/O, clock reads, or randomness. */
export function serializeConversation(conversation: Conversation): string {
  validateConversation(conversation);
  let output = `---\nformatVersion: 1\ntitle: ${emitQuotedValue(conversation.title)}\ncreatedAt: ${emitQuotedValue(conversation.createdAt)}\nupdatedAt: ${emitQuotedValue(conversation.updatedAt)}\n---\n`;
  if (conversation.messages.length === 0) return output;
  output += '\n';
  for (let index = 0; index < conversation.messages.length; index += 1) {
    const block = conversation.messages[index];
    if (block === undefined) continue;
    const body = block.body.split('\n').map(escapeCanonicalBodyLine).join('\n');
    const separator = index === conversation.messages.length - 1 ? '\n' : '\n\n';
    // Contracts §3.5 CR stuffing applies to the body plus its framing
    // separator: every CRLF becomes CRCRLF. The parser's global CRLF → LF
    // normalization then removes exactly one CR and restores the model.
    const framedBody = `${body}${separator}`.replace(/\r\n/g, '\r\r\n');
    output += `${delimiterFor(block)}\n${framedBody}`;
  }
  return output;
}

export const serializeConversationMarkdown = serializeConversation;
export const serialize = serializeConversation;

function parseInternal(input: string): ConversationParseResult {
  if (typeof input !== 'string') return failure('Conversation input must be text', 1);
  let text = input;
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  text = text.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  if (lines[0] !== '---') return failure('Front matter must be first', 1);
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '---') {
      closing = index;
      break;
    }
  }
  if (closing < 0) return failure('Unterminated front matter', 1);
  let frontMatter: FrontMatter;
  try {
    frontMatter = parseFrontMatter(lines.slice(1, closing).join('\n'));
  } catch (error) {
    return failure(
      error instanceof Error ? error.message : 'Invalid front matter',
      Math.min(closing + 1, lines.length),
    );
  }

  const messages: ConversationBlock[] = [];
  let index = closing + 1;
  let seenDelimiter = false;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (!DELIMITER_LIKE.test(line)) {
      if (!seenDelimiter && line !== '') {
        return failure('Text before the first delimiter is not allowed', index + 1);
      }
      index += 1;
      continue;
    }
    seenDelimiter = true;
    let delimiter: ParsedDelimiter;
    try {
      delimiter = parseDelimiter(line);
    } catch (error) {
      return failure(error instanceof Error ? error.message : 'Malformed delimiter', index + 1);
    }
    const delimiterLine = index + 1;
    let end = index + 1;
    while (end < lines.length && !DELIMITER_LIKE.test(lines[end] ?? '')) end += 1;
    const bodyLines = lines.slice(index + 1, end).map(unescapeCanonicalBodyLine);
    let bodyStart = 0;
    let bodyEnd = bodyLines.length;
    while (bodyStart < bodyEnd && bodyLines[bodyStart] === '') bodyStart += 1;
    while (bodyEnd > bodyStart && bodyLines[bodyEnd - 1] === '') bodyEnd -= 1;
    const body = bodyLines.slice(bodyStart, bodyEnd).join('\n');
    try {
      messages.push(blockFromDelimiter(delimiter, body));
    } catch (error) {
      return failure(error instanceof Error ? error.message : 'Malformed block', delimiterLine);
    }
    index = end;
  }
  try {
    validateGrouping(messages);
  } catch (error) {
    return failure(
      error instanceof Error ? error.message : 'Invalid block grouping',
      Math.max(1, closing + 2),
    );
  }
  return {
    ok: true,
    value: {
      formatVersion: CONVERSATION_FORMAT_VERSION,
      title: frontMatter.title,
      createdAt: frontMatter.createdAt,
      updatedAt: frontMatter.updatedAt,
      messages,
    },
  };
}

/** Parses content without throwing for malformed input (INV-09/INV-10). */
export function parseConversation(input: string): ConversationParseResult {
  try {
    return parseInternal(input);
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Malformed conversation', 1);
  }
}

export const parseConversationMarkdown = parseConversation;
export const parse = parseConversation;

export function parseConversationOrThrow(input: string): Conversation {
  const result = parseConversation(input);
  if (!result.ok) throw new ConversationFormatError(result.reason, result.line);
  return result.value;
}

/** Title derivation is deterministic and never calls a model. */
export function titleFromFirstUserMessage(body: string): string {
  const flattened = normalizeCanonicalBody(body)
    .replace(/[\n\r\u0085\u2028\u2029]+/gu, ' ')
    .trim();
  if (flattened.length === 0) return 'New conversation';
  const characters = [...flattened];
  if (characters.length <= 60) return flattened;
  let candidate = characters.slice(0, 60).join('');
  const boundary = Math.max(candidate.lastIndexOf(' '), candidate.lastIndexOf('\t'));
  if (boundary > 0) candidate = candidate.slice(0, boundary);
  return candidate.trimEnd() || characters.slice(0, 60).join('');
}
