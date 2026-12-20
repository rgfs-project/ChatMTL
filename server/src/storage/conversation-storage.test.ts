import { mkdtemp, readFile, rm, writeFile, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ErrorCode } from '@shared/errors';
import { serializeConversation } from '@shared/conversation-format';
import type { Conversation } from '@shared/conversation';

import { AppError } from '../errors/app-error';
import { createNullLogger } from '../logger';
import { atomicWriteFile } from './atomic';
import { ConversationStorage } from './conversation-storage';
import { PathValidationError, StoragePaths } from './paths';

const USER = '00000000-0000-0000-0000-000000000000';
const ID = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';
const MESSAGE = '33333333-3333-3333-3333-333333333333';
const ASSISTANT = '44444444-4444-4444-4444-444444444444';
const STAMP = '2026-01-01T00:00:00.000Z';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function dataDir(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase3-storage-'));
  temporaryDirectories.push(directory);
  return directory;
}

function storage(
  directory: string,
  options: ConstructorParameters<typeof ConversationStorage>[0] = {},
) {
  return new ConversationStorage({
    dataDir: directory,
    localUserId: USER,
    logger: createNullLogger(),
    ...options,
  });
}

function emptyConversation(): Conversation {
  return {
    formatVersion: 1,
    title: 'New conversation',
    createdAt: STAMP,
    updatedAt: STAMP,
    messages: [],
  };
}

describe('central safe paths (INV-12)', () => {
  it('INV-12: rejects traversal and non-UUID path segments before filesystem access', async () => {
    const directory = await dataDir();
    const paths = new StoragePaths(directory, USER);
    expect(() => paths.conversationPath('../outside')).toThrow(PathValidationError);
    expect(() => paths.conversationPath('..\\outside')).toThrow(PathValidationError);
    expect(() => paths.toolSidecarPath('/tmp/outside')).toThrow(PathValidationError);
    expect(() => new StoragePaths(directory, '_system')).toThrow(PathValidationError);
    expect(() => new StoragePaths(directory, 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA')).toThrow(
      PathValidationError,
    );
    expect(paths.conversationPath(ID)).toBe(path.join(directory, USER, 'chats', `${ID}.md`));
    expect(paths.assertInside(path.join(directory, USER, 'chats', '..', 'index'))).toBe(
      path.join(directory, USER, 'index'),
    );
    expect(() => paths.assertInside(path.join(directory, '..', 'outside'))).toThrow(
      PathValidationError,
    );
  });
});

describe('atomic durable storage and locking', () => {
  it('INV-08: a failure before rename preserves the old file and leaves non-evidence temp', async () => {
    const directory = await dataDir();
    const paths = new StoragePaths(directory, USER);
    const target = paths.conversationPath(ID);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'old', 'utf8');
    await expect(
      atomicWriteFile(paths, target, 'new', {
        beforeRename: () => {
          throw new Error('simulated crash before rename');
        },
        idFactory: () => '55555555-5555-5555-5555-555555555555',
      }),
    ).rejects.toThrow(/simulated crash/);
    expect(await readFile(target, 'utf8')).toBe('old');
    const temp = paths.tempPathFor(target, '55555555-5555-5555-5555-555555555555');
    expect(await readFile(temp, 'utf8')).toBe('new');
  });

  it('INV-08: startup removes only old recognized temp files', async () => {
    const directory = await dataDir();
    const paths = new StoragePaths(directory, USER);
    await mkdir(paths.chatsDirectory(), { recursive: true });
    const oldTemp = paths.tempPathFor(
      paths.conversationPath(ID),
      '55555555-5555-5555-5555-555555555555',
    );
    const genericTemp = path.join(paths.chatsDirectory(), '.conversation.md.random.tmp');
    const unknown = path.join(paths.chatsDirectory(), 'keep.tmp');
    await writeFile(oldTemp, 'partial', 'utf8');
    await writeFile(genericTemp, 'partial', 'utf8');
    await writeFile(unknown, 'keep', 'utf8');
    const old = new Date(Date.now() - 60_000);
    const { utimes } = await import('node:fs/promises');
    await utimes(oldTemp, old, old);
    await utimes(genericTemp, old, old);
    const store = storage(directory, { startedAt: Date.now() });
    await store.initialize();
    await expect(stat(oldTemp)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(genericTemp)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(unknown, 'utf8')).toBe('keep');
  });

  it('INV-08: concurrent appends hold the per-conversation lock and lose no messages', async () => {
    const directory = await dataDir();
    const store = storage(directory, { now: () => Date.now() });
    await store.createConversation({ id: ID });
    let sequence = 0;
    const idFactory = () => {
      sequence += 1;
      return `00000000-0000-0000-0000-${String(sequence).padStart(12, '0')}`;
    };
    const lockedStore = storage(directory, { idFactory });
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        lockedStore.appendUserMessage(ID, `message-${index}`),
      ),
    );
    const result = await lockedStore.read(ID);
    expect(result.conversation.messages).toHaveLength(12);
    expect(new Set(result.conversation.messages.map((message) => message.body)).size).toBe(12);
    void store;
  });

  it('INV-08: createdAt is immutable and updatedAt is storage-owned across restart', async () => {
    const directory = await dataDir();
    let now = Date.parse('2026-01-01T00:00:00.000Z');
    const store = storage(directory, { now: () => now, idFactory: () => MESSAGE });
    const created = await store.createConversation({ id: ID });
    const createdAt = created.conversation.createdAt;
    now += 1000;
    await store.appendUserMessage(ID, 'hello');
    const beforeRestart = await store.read(ID);
    expect(beforeRestart.conversation.createdAt).toBe(createdAt);
    expect(beforeRestart.conversation.updatedAt).not.toBe(createdAt);
    const restarted = storage(directory, { now: () => now + 1000 });
    const afterRestart = await restarted.read(ID);
    expect(afterRestart.conversation).toEqual(beforeRestart.conversation);
    await expect(restarted.renameConversation(ID, 'Renamed')).resolves.toMatchObject({
      conversation: { createdAt, title: 'Renamed' },
    });
  });

  it('INV-07: terminal group is atomic, ordered, auto-titles, and idempotent', async () => {
    const directory = await dataDir();
    let now = Date.parse(STAMP);
    const store = storage(directory, { now: () => (now += 1), idFactory: () => MESSAGE });
    await store.createConversation({ id: ID });
    await store.appendUserMessage(ID, 'first user message');
    const assistant = {
      type: 'assistant',
      id: ASSISTANT,
      body: 'answer',
      status: 'complete',
      provider: 'local',
      model: 'model',
    } as const;
    const tool = {
      type: 'tool',
      id: '55555555-5555-5555-5555-555555555555',
      assistantId: ASSISTANT,
      callId: 'call',
      name: 'tool',
      arguments: '{}',
      status: 'complete',
      body: 'result',
    } as const;
    const reasoning = { type: 'reasoning', id: ASSISTANT, body: 'why' } as const;
    const first = await store.appendTerminal(ID, { assistant, reasoning, tools: [tool] });
    expect(first.conversation.title).toBe('first user message');
    expect(first.conversation.messages.slice(-3).map((message) => message.type)).toEqual([
      'tool',
      'reasoning',
      'assistant',
    ]);
    const second = await store.appendTerminal(ID, { assistant, reasoning, tools: [tool] });
    expect(second.alreadyPresent).toBe(true);
    expect(second.conversation.messages).toHaveLength(first.conversation.messages.length);
  });
});

describe('malformed and deletion behavior (INV-10)', () => {
  it('INV-10: malformed files stay byte-identical, isolated, and deletable', async () => {
    const directory = await dataDir();
    const store = storage(directory);
    await store.createConversation({ id: ID });
    await store.createConversation({ id: OTHER });
    const paths = store.paths;
    const malformed = `${serializeConversation(emptyConversation())}\n<!-- cc:user id=bad -->\n`;
    await writeFile(paths.conversationPath(ID), malformed, 'utf8');
    const before = await readFile(paths.conversationPath(ID), 'utf8');
    const result = await store.readResult(ID);
    expect(result.status).toBe('malformed');
    await expect(store.read(ID)).rejects.toMatchObject({
      code: ErrorCode.CONVERSATION_MALFORMED,
      status: 422,
    });
    await expect(store.appendUserMessage(ID, 'no write')).rejects.toMatchObject({
      code: ErrorCode.CONVERSATION_MALFORMED,
    });
    expect(await readFile(paths.conversationPath(ID), 'utf8')).toBe(before);
    expect((await store.read(OTHER)).conversation.messages).toEqual([]);
    await store.deleteConversation(ID);
    await expect(store.read(ID)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect((await store.read(OTHER)).id).toBe(OTHER);
  });

  it('INV-10: deletion mark wins before cleanup and startup resumes without parsing it', async () => {
    const directory = await dataDir();
    let markObserved = false;
    const store = storage(directory, {
      onDeletionMark: async (id) => {
        expect(id).toBe(ID);
        markObserved = true;
        expect(await readFile(store.paths.deletionMarkPath(ID), 'utf8')).toContain('formatVersion');
        throw new Error('simulated crash after mark');
      },
    });
    await store.createConversation({ id: ID });
    await writeFile(store.paths.toolSidecarPath(ID), '{not json', 'utf8');
    await expect(store.deleteConversation(ID)).rejects.toThrow(/simulated crash/);
    expect(markObserved).toBe(true);
    expect(await readFile(store.paths.deletionMarkPath(ID), 'utf8')).toContain('formatVersion');
    await expect(stat(store.paths.conversationPath(ID))).rejects.toMatchObject({ code: 'ENOENT' });
    const restarted = storage(directory);
    await restarted.initialize();
    await expect(stat(restarted.paths.deletionMarkPath(ID))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(stat(restarted.paths.toolSidecarPath(ID))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('INV-10: sidecar missing/invalid/unreadable rules fail closed and preserve invalid bytes', async () => {
    const directory = await dataDir();
    const store = storage(directory);
    await store.createConversation({ id: ID });
    expect(await store.readToolSidecar(ID)).toEqual({
      disabledTools: [],
      allToolsDisabled: false,
      valid: true,
    });
    const sidecar = store.paths.toolSidecarPath(ID);
    await writeFile(sidecar, JSON.stringify({ disabledTools: ['search'] }), 'utf8');
    expect(await store.readToolSidecar(ID)).toEqual({
      disabledTools: ['search'],
      allToolsDisabled: false,
      valid: true,
    });
    const invalidBytes = JSON.stringify({ disabledTools: ['search', 'search'], extra: true });
    await writeFile(sidecar, invalidBytes, 'utf8');
    expect(await store.readToolSidecar(ID)).toEqual({
      disabledTools: [],
      allToolsDisabled: true,
      valid: false,
    });
    expect(await readFile(sidecar, 'utf8')).toBe(invalidBytes);
  });

  it('INV-10: an unreadable sidecar disables every tool and remains untouched', async () => {
    const directory = await dataDir();
    const store = storage(directory);
    await store.createConversation({ id: ID });
    const sidecar = store.paths.toolSidecarPath(ID);
    // A directory at the file path produces a real read error on the supported
    // Node filesystems without relying on POSIX permission-bit behavior.
    await mkdir(sidecar);
    expect(await store.readToolSidecar(ID)).toEqual({
      disabledTools: [],
      allToolsDisabled: true,
      valid: false,
    });
    expect((await stat(sidecar)).isDirectory()).toBe(true);
    await expect(store.readToolSidecar(OTHER)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it('INV-08/INV-10: cleanup and inventory failures abort before deletion sweeps', async () => {
    const directory = await dataDir();
    const store = storage(directory);
    await store.createConversation({ id: ID });
    await store.createConversation({ id: OTHER });
    const sidecar = store.paths.toolSidecarPath(OTHER);
    const invalidSidecar = '{not json';
    await writeFile(sidecar, invalidSidecar, 'utf8');
    store.setDeletionMarkHandler(() => {
      throw new Error('simulated crash after mark');
    });
    await expect(store.deleteConversation(OTHER)).rejects.toThrow(/simulated crash/);
    const mark = store.paths.deletionMarkPath(OTHER);
    expect((await stat(mark)).isFile()).toBe(true);

    const cleanupFailure = storage(directory);
    cleanupFailure.cleanupTempFiles = async () => {
      throw new Error('simulated temp-cleanup failure');
    };
    await expect(cleanupFailure.initialize()).rejects.toThrow(/temp-cleanup/);
    expect((await stat(mark)).isFile()).toBe(true);
    expect(await readFile(sidecar, 'utf8')).toBe(invalidSidecar);

    const inventoryFailure = storage(directory);
    const readLocked = inventoryFailure.readResultLocked.bind(inventoryFailure);
    inventoryFailure.readResultLocked = async (conversationId) => {
      if (conversationId === ID) throw new Error('simulated inventory read failure');
      return readLocked(conversationId);
    };
    await expect(inventoryFailure.initialize()).rejects.toThrow(/inventory read/);
    expect((await stat(mark)).isFile()).toBe(true);
    expect(await readFile(sidecar, 'utf8')).toBe(invalidSidecar);
    expect((await stat(store.paths.conversationPath(ID))).isFile()).toBe(true);
  });

  it('INV-10: startup removes a validated orphan sidecar without trusting its JSON', async () => {
    const directory = await dataDir();
    const store = storage(directory);
    await store.initialize();
    await writeFile(store.paths.toolSidecarPath(ID), '{ definitely not json', 'utf8');
    const restarted = storage(directory);
    await restarted.initialize();
    await expect(stat(restarted.paths.toolSidecarPath(ID))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

describe('storage errors', () => {
  it('INV-10: filesystem read failures remain distinct from malformed content', async () => {
    const directory = await dataDir();
    const store = storage(directory);
    await store.createConversation({ id: ID });
    const canonical = store.paths.conversationPath(ID);
    await rm(canonical);
    await mkdir(canonical);
    const error = await store.readResult(ID).then(
      () => {
        throw new Error('Expected the directory read to fail');
      },
      (reason: unknown) => reason,
    );
    expect(error).not.toBeInstanceOf(AppError);
    expect((error as { code?: string }).code).not.toBe(ErrorCode.CONVERSATION_MALFORMED);
  });

  it('keeps AppError malformed and not-found classes distinct', async () => {
    const directory = await dataDir();
    const store = storage(directory);
    await expect(store.read(ID)).rejects.toBeInstanceOf(AppError);
    await expect(store.read(ID)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND, status: 404 });
  });
});
