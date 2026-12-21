import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  decodeWalBytes,
  makeWalRecord,
  parseWalRecordLine,
  serializeWalRecord,
  walSerializedBytes,
} from './wal';

const generationId = '11111111-1111-4111-8111-111111111111';

describe('Phase 6 canonical WAL serialization (INV-21)', () => {
  it('INV-21: emits exact key order, compact JSON, UTF-8 length, hash, and one LF', () => {
    const record = makeWalRecord({
      generationId,
      eventId: 1,
      kind: 'content',
      offset: 0,
      payload: '€\n\u0001',
      epoch: 7,
    });
    const expected = `${JSON.stringify({
      v: 1,
      generationId,
      eventId: 1,
      kind: 'content',
      offset: 0,
      length: Buffer.byteLength(record.payload),
      payload: record.payload,
      sha256: createHash('sha256').update(record.payload).digest('hex'),
      epoch: 7,
    })}\n`;
    expect(serializeWalRecord(record)).toBe(expected);
    expect(walSerializedBytes(record)).toBe(Buffer.byteLength(expected));
    expect(parseWalRecordLine(expected)).toEqual(record);
  });

  it('INV-21: rejects completed-record corruption and non-canonical serialization', () => {
    const record = makeWalRecord({
      generationId,
      eventId: 1,
      kind: 'reasoning',
      offset: 0,
      payload: 'a',
      epoch: 1,
    });
    const line = serializeWalRecord(record);
    expect(() => parseWalRecordLine(line.replace('"a"', '"b"'))).toThrow();
    expect(() => parseWalRecordLine(line.replace('{"v":1', '{ "v":1'))).toThrow();
    expect(() => parseWalRecordLine(line.slice(0, -1))).toThrow();
  });

  it('INV-21: separates complete records from only an incomplete final tail', () => {
    const first = serializeWalRecord(
      makeWalRecord({
        generationId,
        eventId: 1,
        kind: 'content',
        offset: 0,
        payload: 'a',
        epoch: 1,
      }),
    );
    const second = serializeWalRecord(
      makeWalRecord({
        generationId,
        eventId: 2,
        kind: 'content',
        offset: 1,
        payload: 'b',
        epoch: 2,
      }),
    );
    const decoded = decodeWalBytes(Buffer.from(first + second.slice(0, -2)));
    expect(decoded.records).toHaveLength(1);
    expect(decoded.completeBytes).toBe(Buffer.byteLength(first));
    expect(decoded.incompleteTail).toBe(second.slice(0, -2));
  });

  it('INV-21: retains a split multibyte final character as physical tail bytes', () => {
    const first = serializeWalRecord(
      makeWalRecord({
        generationId,
        eventId: 1,
        kind: 'content',
        offset: 0,
        payload: 'a',
        epoch: 0,
      }),
    );
    const second = Buffer.from(
      serializeWalRecord(
        makeWalRecord({
          generationId,
          eventId: 2,
          kind: 'content',
          offset: 1,
          payload: '€',
          epoch: 1,
        }),
      ),
    );
    const euro = second.indexOf(Buffer.from('€'));
    const cut = euro + 1;
    const decoded = decodeWalBytes(Buffer.concat([Buffer.from(first), second.subarray(0, cut)]));
    expect(decoded.records).toHaveLength(1);
    expect(decoded.records[0]?.epoch).toBe(0);
    expect(decoded.completeBytes).toBe(Buffer.byteLength(first));
    expect(decoded.incompleteTailBytes).toEqual(second.subarray(0, cut));
  });
});
