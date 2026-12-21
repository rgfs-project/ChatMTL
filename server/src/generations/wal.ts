import { createHash } from 'node:crypto';

import { isCanonicalUuid } from '@shared/conversation';
import { isUnicodeScalarText } from '@shared/canonical-stream';

export const WAL_VERSION = 1 as const;
export type WalKind = 'content' | 'reasoning';

export interface WalRecord {
  v: typeof WAL_VERSION;
  generationId: string;
  eventId: number;
  kind: WalKind;
  offset: number;
  length: number;
  payload: string;
  sha256: string;
  epoch: number;
}

export class WalValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WalValidationError';
  }
}

function safeInteger(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function recordKeys(value: Record<string, unknown>): boolean {
  return (
    Object.keys(value).join(',') ===
    'v,generationId,eventId,kind,offset,length,payload,sha256,epoch'
  );
}

export function validateWalRecord(value: unknown): asserts value is WalRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WalValidationError('WAL record must be an object');
  }
  const record = value as Record<string, unknown>;
  if (!recordKeys(record)) throw new WalValidationError('WAL record keys/order are invalid');
  if (record.v !== WAL_VERSION) throw new WalValidationError('Unsupported WAL version');
  if (!isCanonicalUuid(record.generationId)) {
    throw new WalValidationError('WAL generation id is invalid');
  }
  if (!safeInteger(record.eventId, 1)) throw new WalValidationError('WAL event id is invalid');
  if (record.kind !== 'content' && record.kind !== 'reasoning') {
    throw new WalValidationError('WAL kind is invalid');
  }
  if (!safeInteger(record.offset, 0) || !safeInteger(record.length, 0)) {
    throw new WalValidationError('WAL offset/length is invalid');
  }
  if (!safeInteger(record.epoch, 0)) throw new WalValidationError('WAL epoch is invalid');
  if (!isUnicodeScalarText(record.payload)) {
    throw new WalValidationError('WAL payload is not Unicode-scalar text');
  }
  const bytes = Buffer.from(record.payload, 'utf8');
  if (bytes.length !== record.length) throw new WalValidationError('WAL payload length mismatch');
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (record.sha256 !== hash || !/^[0-9a-f]{64}$/.test(record.sha256)) {
    throw new WalValidationError('WAL payload hash mismatch');
  }
}

/** Node 22 JSON.stringify insertion order + exactly one LF is normative. */
export function serializeWalRecord(record: WalRecord): string {
  validateWalRecord(record);
  return `${JSON.stringify({
    v: record.v,
    generationId: record.generationId,
    eventId: record.eventId,
    kind: record.kind,
    offset: record.offset,
    length: record.length,
    payload: record.payload,
    sha256: record.sha256,
    epoch: record.epoch,
  })}\n`;
}

export function walSerializedBytes(record: WalRecord): number {
  return Buffer.byteLength(serializeWalRecord(record), 'utf8');
}

export function makeWalRecord(value: {
  generationId: string;
  eventId: number;
  kind: WalKind;
  offset: number;
  payload: string;
  epoch: number;
}): WalRecord {
  const bytes = Buffer.from(value.payload, 'utf8');
  return {
    v: WAL_VERSION,
    generationId: value.generationId,
    eventId: value.eventId,
    kind: value.kind,
    offset: value.offset,
    length: bytes.length,
    payload: value.payload,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    epoch: value.epoch,
  };
}

/** Parse one complete physical line, rejecting non-canonical JSON and hashes. */
export function parseWalRecordLine(line: string): WalRecord {
  if (!line.endsWith('\n') || line.endsWith('\n\n')) {
    throw new WalValidationError('WAL record must end in exactly one LF');
  }
  const text = line.slice(0, -1);
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new WalValidationError('WAL record is not valid JSON');
  }
  validateWalRecord(value);
  if (serializeWalRecord(value) !== line) {
    throw new WalValidationError('WAL record is not canonically serialized');
  }
  return value;
}

export interface WalDecodeResult {
  records: WalRecord[];
  completeBytes: number;
  incompleteTail: string;
}

/** Decode complete lines and retain only an incomplete final line as a tail. */
export function decodeWalBytes(bytes: Uint8Array): WalDecodeResult {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const records: WalRecord[] = [];
  let offset = 0;
  let completeBytes = 0;
  while (offset < text.length) {
    const newline = text.indexOf('\n', offset);
    if (newline < 0) break;
    const line = text.slice(offset, newline + 1);
    records.push(parseWalRecordLine(line));
    completeBytes += Buffer.byteLength(line, 'utf8');
    offset = newline + 1;
  }
  return { records, completeBytes, incompleteTail: text.slice(offset) };
}
