import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DataPaths } from '../storage/paths';
import { validateCheckpointRecordClass, type GenerationCheckpoint } from './checkpoint';
import { DurableGenerationStore, DurableIOError } from './durable-store';
import { classifyRecovery, assertRecoveryArtifactInventory } from './recovery';
import { makeWalRecord, serializeWalRecord } from './wal';

const temporaryDirectories: string[] = [];
const generationId = '11111111-1111-4111-8111-111111111111';
const conversationId = '22222222-2222-4222-8222-222222222222';
const ownerId = '33333333-3333-4333-8333-333333333333';

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatmtl-phase6-store-'));
  temporaryDirectories.push(directory);
  const paths = new DataPaths(directory);
  const store = new DurableGenerationStore({ paths, now: () => 1000 });
  await store.initialize();
  return { directory, paths, store };
}

function checkpoint(overrides: Partial<GenerationCheckpoint> = {}): GenerationCheckpoint {
  return {
    ownerId,
    conversationId,
    generationId,
    userMessageId: '44444444-4444-4444-8444-444444444444',
    assistantMessageId: '55555555-5555-4555-8555-555555555555',
    providerId: 'local',
    model: 'fixture',
    state: 'pending',
    request: { messages: [] },
    serializedRequest: '{"messages":[]}',
    initialOutcome: 'accepted',
    canonicalPersisted: false,
    contentOrigin: 'live',
    persistenceConflict: null,
    epoch: 1,
    eventIdHighWater: 0,
    eventSkipRanges: [],
    walContentSnapshot: '',
    walReasoningSnapshot: '',
    walContentUtf8Bytes: 0,
    walReasoningUtf8Bytes: 0,
    walBytes: 0,
    tools: [],
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('Phase 6 durable checkpoint/WAL store (INV-21)', () => {
  it('INV-21: appends exact WAL bytes and advances writer epochs above recovered maxima', async () => {
    const { paths, store } = await fixture();
    await store.createCheckpoint(checkpoint());
    const appended = await store.appendWal(generationId, { kind: 'content', payload: 'a' });
    expect(appended.record.eventId).toBe(1);
    expect(appended.record.epoch).toBe(2);
    expect(await readFile(paths.generationWalPath(generationId), 'utf8')).toBe(appended.serialized);
    const updated = await store.writeCheckpoint(generationId, (current) => ({
      ...current,
      eventIdHighWater: 1,
      walContentSnapshot: 'a',
      walContentUtf8Bytes: 1,
      walBytes: appended.completeBytes,
    }));
    expect(updated.epoch).toBe(3);
    const second = await store.appendWal(generationId, { kind: 'content', payload: 'b' });
    expect(second.record.epoch).toBe(4);
    expect(second.record.offset).toBe(1);
  });

  it('INV-21: honors exact serialized-byte fit and rejects one byte over before append', async () => {
    const { store } = await fixture();
    const record = makeWalRecord({
      generationId,
      eventId: 1,
      kind: 'content',
      offset: 0,
      payload: '€',
      epoch: 2,
    });
    const bytes = Buffer.byteLength(serializeWalRecord(record));
    const exact = new DurableGenerationStore({
      paths: store.paths,
      walMaxBytes: bytes,
      now: () => 1000,
    });
    await exact.createCheckpoint(checkpoint());
    await expect(
      exact.appendWal(generationId, { kind: 'content', payload: '€' }),
    ).resolves.toBeDefined();
    const over = new DurableGenerationStore({
      paths: store.paths,
      walMaxBytes: bytes - 1,
      now: () => 1000,
    });
    await expect(
      over.appendWal(generationId, { kind: 'content', payload: '€' }),
    ).rejects.toMatchObject({ operation: 'WAL bound' });
  });

  it('INV-21: distinguishes known pre-rename failure from uncertain post-rename failure', async () => {
    const { store } = await fixture();
    const known = new DurableGenerationStore({
      paths: store.paths,
      faultHooks: {
        beforeCheckpointRename: () => {
          throw new Error('EIO');
        },
      },
    });
    await expect(known.createCheckpoint(checkpoint())).rejects.toMatchObject({ uncertain: false });
    expect(await known.tryReadCheckpoint(generationId)).toBeNull();
    const uncertain = new DurableGenerationStore({
      paths: store.paths,
      faultHooks: {
        afterCheckpointRename: () => {
          throw new Error('EIO');
        },
      },
    });
    await expect(uncertain.createCheckpoint(checkpoint())).rejects.toMatchObject({
      uncertain: true,
    });
    expect(await uncertain.tryReadCheckpoint(generationId)).not.toBeNull();
  });

  it('INV-21: WAL uncertainty never rolls back a complete fsynced record', async () => {
    const { store } = await fixture();
    await store.createCheckpoint(checkpoint());
    const faulted = new DurableGenerationStore({
      paths: store.paths,
      faultHooks: {
        afterWalAppend: () => {
          throw new Error('EIO');
        },
      },
    });
    await expect(
      faulted.appendWal(generationId, { kind: 'content', payload: 'a' }),
    ).rejects.toMatchObject({ uncertain: true });
    expect((await faulted.readWal(generationId)).records).toHaveLength(1);
  });

  it('INV-21: classifies interrupted, complete-group, no-write, and expiry priority', async () => {
    const { store } = await fixture();
    const emptyWal = { records: [], completeBytes: 0, incompleteTail: '', bytes: Buffer.alloc(0) };
    const validParent = { status: 'valid' as const, group: { status: 'absent' as const } };
    const interrupted = classifyRecovery(
      { checkpoint: checkpoint({ terminalAt: 1 }), wal: emptyWal, parent: validParent },
      { startupNow: 100000, retentionMs: 10 },
    );
    expect(interrupted.class).toBe(5);
    expect(interrupted.append).toBe(true);
    expect(interrupted.outcome).toMatchObject({ winningState: 'interrupted' });
    const complete = classifyRecovery(
      {
        checkpoint: checkpoint({
          state: 'commitPending',
          outcome: {
            winningState: 'completed',
            rootError: null,
            disposition: { kind: 'canonical' },
          },
        }),
        wal: emptyWal,
        parent: {
          status: 'valid',
          group: {
            status: 'complete',
            assistant: {
              type: 'assistant',
              id: checkpoint().assistantMessageId,
              body: 'A',
              status: 'complete',
            },
          },
        },
      },
      { startupNow: 1000, retentionMs: 10 },
    );
    expect(complete.class).toBe(4);
    expect(complete.terminalState).toBe('completed');
    expect(complete.content).toBe('A');
    const noWrite = classifyRecovery(
      {
        checkpoint: checkpoint({
          state: 'commitPending',
          contentOrigin: 'unpersisted',
          noWriteCause: 'canonical_write_failed',
          persistenceConflict: { kind: 'canonical_write_failed', safeCode: 'INTERNAL' },
          outcome: {
            winningState: 'failed',
            rootError: { code: 'PAYLOAD_TOO_LARGE' },
            disposition: { kind: 'no-write', noWriteCause: 'canonical_write_failed' },
          },
        }),
        wal: emptyWal,
        parent: validParent,
      },
      { startupNow: 1000, retentionMs: 10 },
    );
    expect(noWrite.class).toBe(3);
    expect(noWrite.append).toBe(false);
    expect(noWrite.terminalState).toBe('failed');
    const expired = classifyRecovery(
      {
        checkpoint: checkpoint({
          state: 'failed',
          terminalAt: 1,
          contentOrigin: 'unpersisted',
          noWriteCause: 'canonical_write_failed',
          persistenceConflict: { kind: 'canonical_write_failed', safeCode: 'INTERNAL' },
          outcome: {
            winningState: 'failed',
            rootError: null,
            disposition: { kind: 'no-write', noWriteCause: 'canonical_write_failed' },
          },
        }),
        wal: emptyWal,
        parent: validParent,
      },
      { startupNow: 11, retentionMs: 10 },
    );
    expect(expired.class).toBe(1);
  });

  it('INV-21: rejects orphan WAL and class-0 no-write/complete-group conflicts', async () => {
    expect(() => assertRecoveryArtifactInventory([], [generationId])).toThrow(/orphan/i);
    const emptyWal = { records: [], completeBytes: 0, incompleteTail: '', bytes: Buffer.alloc(0) };
    expect(() =>
      classifyRecovery(
        {
          checkpoint: checkpoint({
            contentOrigin: 'unpersisted',
            noWriteCause: 'group_conflict',
            persistenceConflict: { kind: 'group_conflict', safeCode: 'CONFLICT' },
            outcome: {
              winningState: 'failed',
              rootError: null,
              disposition: { kind: 'no-write', noWriteCause: 'group_conflict' },
            },
          }),
          wal: emptyWal,
          parent: {
            status: 'valid',
            group: {
              status: 'complete',
              assistant: {
                type: 'assistant',
                id: checkpoint().assistantMessageId,
                body: 'A',
                status: 'failed',
              },
            },
          },
        },
        { startupNow: 1000, retentionMs: 10 },
      ),
    ).toThrow();
  });

  it('INV-21: recovers a preterminal no-write disposition update without append', () => {
    const emptyWal = { records: [], completeBytes: 0, incompleteTail: '', bytes: Buffer.alloc(0) };
    const plan = classifyRecovery(
      {
        checkpoint: checkpoint({
          state: 'commitPending',
          outcome: {
            winningState: 'completed',
            rootError: { code: 'PAYLOAD_TOO_LARGE' },
            disposition: { kind: 'no-write', noWriteCause: 'canonical_write_failed' },
          },
        }),
        wal: emptyWal,
        parent: { status: 'valid', group: { status: 'absent' } },
      },
      { startupNow: 1000, retentionMs: 10000 },
    );
    expect(plan.class).toBe(3);
    expect(plan.append).toBe(false);
    expect(plan.terminalState).toBe('failed');
    expect(plan.rootError).toEqual({ code: 'PAYLOAD_TOO_LARGE' });
  });

  it('INV-21: retains only an exactly mapped existing terminal class-2 record', () => {
    const emptyWal = { records: [], completeBytes: 0, incompleteTail: '', bytes: Buffer.alloc(0) };
    const existing = checkpoint({
      state: 'failed',
      contentOrigin: 'unpersisted',
      noWriteCause: 'malformed_parent',
      persistenceConflict: { kind: 'malformed_parent', safeCode: 'CONVERSATION_MALFORMED' },
      terminalEventId: 1,
      eventIdHighWater: 1,
      terminalAt: 100,
    });
    const evidence = {
      checkpoint: existing,
      wal: emptyWal,
      parent: { status: 'malformed' as const, group: { status: 'absent' as const } },
    };
    const plan = classifyRecovery(evidence, { startupNow: 1000, retentionMs: 10000 });
    expect(plan.class).toBe(2);
    expect(plan.createOutcome).toBe(false);
    expect(() =>
      classifyRecovery(
        {
          ...evidence,
          checkpoint: {
            ...existing,
            persistenceConflict: { kind: 'malformed_parent', safeCode: 'CONFLICT' },
          },
        },
        { startupNow: 1000, retentionMs: 10000 },
      ),
    ).toThrow(/mapping/i);
  });

  it('INV-21: complete groups preserve parent and tool outcomes across two reads', () => {
    const emptyWal = { records: [], completeBytes: 0, incompleteTail: '', bytes: Buffer.alloc(0) };
    const assistantId = checkpoint().assistantMessageId;
    const first = {
      id: '66666666-6666-4666-8666-666666666666',
      assistantId,
      callId: 'call-a',
      name: 'alpha',
      arguments: '{}',
      status: 'active' as const,
      body: 'partial',
    };
    const second = {
      id: '77777777-7777-4777-8777-777777777777',
      assistantId,
      callId: 'call-b',
      name: 'beta',
      arguments: '{}',
      status: 'complete' as const,
      body: 'result',
    };
    const evidence = {
      checkpoint: checkpoint({
        state: 'commitPending',
        tools: [first, second],
        outcome: { winningState: 'cancelled', rootError: null, disposition: { kind: 'canonical' } },
      }),
      wal: emptyWal,
      parent: {
        status: 'valid' as const,
        group: {
          status: 'complete' as const,
          assistant: {
            type: 'assistant' as const,
            id: assistantId,
            body: 'edited parent',
            status: 'cancelled' as const,
          },
          tools: [
            { type: 'tool' as const, ...first, status: 'cancelled' as const },
            { type: 'tool' as const, ...second },
          ],
        },
      },
    };
    const options = { startupNow: 1000, retentionMs: 10000 };
    const firstPlan = classifyRecovery(evidence, options);
    const secondPlan = classifyRecovery(evidence, options);
    expect(firstPlan).toEqual(secondPlan);
    expect(firstPlan.class).toBe(4);
    expect(firstPlan.tools.map((tool) => tool.status)).toEqual(['cancelled', 'complete']);
    expect(firstPlan.content).toBe('edited parent');
    expect(() =>
      classifyRecovery(
        {
          ...evidence,
          parent: {
            ...evidence.parent,
            group: {
              ...evidence.parent.group,
              tools: [
                { ...evidence.parent.group.tools[0]!, callId: 'wrong' },
                evidence.parent.group.tools[1]!,
              ],
            },
          },
        },
        options,
      ),
    ).toThrow(/tool/i);
  });

  it('INV-21: aborts unreadable parents, sweep canonical evidence, and bad terminal high-water', () => {
    const emptyWal = { records: [], completeBytes: 0, incompleteTail: '', bytes: Buffer.alloc(0) };
    expect(() =>
      classifyRecovery(
        {
          checkpoint: checkpoint(),
          wal: emptyWal,
          parent: { status: 'io', group: { status: 'absent' } },
        },
        { startupNow: 1000, retentionMs: 10 },
      ),
    ).toThrow(/unreadable/i);
    expect(() =>
      classifyRecovery(
        {
          checkpoint: checkpoint({
            state: 'completed',
            canonicalPersisted: true,
            contentOrigin: 'canonical',
            evictedAt: 1,
            outcome: {
              winningState: 'completed',
              rootError: null,
              disposition: { kind: 'canonical' },
            },
          }),
          wal: emptyWal,
          parent: { status: 'valid', group: { status: 'absent' } },
        },
        { startupNow: 1000, retentionMs: 10 },
      ),
    ).toThrow(/complete canonical group/i);
    expect(() =>
      classifyRecovery(
        {
          checkpoint: checkpoint({
            state: 'failed',
            contentOrigin: 'unpersisted',
            noWriteCause: 'canonical_write_failed',
            persistenceConflict: { kind: 'canonical_write_failed', safeCode: 'INTERNAL' },
            outcome: {
              winningState: 'failed',
              rootError: null,
              disposition: { kind: 'no-write', noWriteCause: 'canonical_write_failed' },
            },
            terminalEventId: 2,
            eventIdHighWater: 1,
          }),
          wal: emptyWal,
          parent: { status: 'valid', group: { status: 'absent' } },
        },
        { startupNow: 1000, retentionMs: 10000 },
      ),
    ).toThrow(/high-water/i);
  });

  it('INV-21: record-class fixtures enforce terminal metadata and no-write content', () => {
    const terminal = checkpoint({
      state: 'completed',
      canonicalPersisted: true,
      contentOrigin: 'canonical',
      terminalEventId: 1,
      eventIdHighWater: 1,
      terminalAt: 1,
      content: 'A',
      reasoning: '',
      outcome: { winningState: 'completed', rootError: null, disposition: { kind: 'canonical' } },
    });
    expect(() => validateCheckpointRecordClass(terminal, 'live-terminal')).not.toThrow();
    expect(() =>
      validateCheckpointRecordClass({ ...terminal, terminalAt: undefined }, 'live-terminal'),
    ).toThrow();
    expect(() =>
      validateCheckpointRecordClass(
        checkpoint({
          state: 'commitPending',
          outcome: {
            winningState: 'interrupted',
            rootError: null,
            disposition: { kind: 'canonical' },
          },
        }),
        'live-commit-pending',
      ),
    ).toThrow(/interrupted/i);
    expect(() =>
      validateCheckpointRecordClass(
        checkpoint({
          state: 'failed',
          contentOrigin: 'unpersisted',
          noWriteCause: 'canonical_write_failed',
          persistenceConflict: { kind: 'canonical_write_failed', safeCode: 'INTERNAL' },
          outcome: {
            winningState: 'failed',
            rootError: null,
            disposition: { kind: 'no-write', noWriteCause: 'canonical_write_failed' },
          },
          terminalEventId: 1,
          eventIdHighWater: 1,
          terminalAt: 1,
          content: 'checkpoint-only',
        }),
        'live-terminal',
      ),
    ).toThrow(/content/i);
  });

  it('INV-21: verification-read EIO remains uncertain for checkpoint and WAL faults', async () => {
    const { store } = await fixture();
    const checkpointFault = new DurableGenerationStore({
      paths: store.paths,
      faultHooks: {
        afterCheckpointRename: () => {
          throw new Error('rename EIO');
        },
        verifyRead: () => {
          throw new Error('verification EIO');
        },
      },
    });
    await expect(checkpointFault.createCheckpoint(checkpoint())).rejects.toMatchObject({
      operation: 'initial checkpoint verification',
      uncertain: true,
    });
    await store.cleanupArtifacts(generationId);
    await store.createCheckpoint(checkpoint());
    const walFault = new DurableGenerationStore({
      paths: store.paths,
      faultHooks: {
        afterWalAppend: () => {
          throw new Error('append EIO');
        },
        verifyRead: () => {
          throw new Error('verification EIO');
        },
      },
    });
    await expect(
      walFault.appendWal(generationId, { kind: 'content', payload: 'a' }),
    ).rejects.toMatchObject({
      operation: 'WAL append verification',
      uncertain: true,
    });
  });

  it('INV-21: startup removes matching temps, preserves unmatched files, and aborts cleanup EIO', async () => {
    const { paths, store } = await fixture();
    const temporary = paths.tempPathFor(
      paths.generationCheckpointPath(generationId),
      '88888888-8888-4888-8888-888888888888',
    );
    const unmatched = paths.assertInside(path.join(paths.generationsDirectory(), 'keep.txt'));
    await writeFile(temporary, 'non-evidence');
    await writeFile(unmatched, 'keep');
    await new DurableGenerationStore({ paths }).initialize();
    await expect(access(temporary)).rejects.toThrow();
    expect(await readFile(unmatched, 'utf8')).toBe('keep');
    await writeFile(temporary, 'non-evidence');
    const failing = new DurableGenerationStore({
      paths,
      faultHooks: {
        beforeTempCleanup: () => {
          throw new Error('cleanup EIO');
        },
      },
    });
    await expect(failing.initialize()).rejects.toThrow(/cleanup EIO/);
    expect(await readFile(unmatched, 'utf8')).toBe('keep');
    expect(store.paths.dataDir).toBe(paths.dataDir);
  });
});
