import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ErrorCode } from '@shared/errors';
import { GenerationState, type GenerationSseEvent, type ModelInfo } from '@shared/generation';

import { UserRegistry } from '../auth/user-registry';
import { MultiUserConversationService } from '../conversations/multiuser-conversation-service';
import { createNullLogger } from '../logger';
import type { Provider, ProviderChatRequest, ProviderStreamCallbacks } from '../providers/types';
import { DataPaths } from '../storage/paths';
import { FastPasswordHasher } from '../testing/auth';
import { MultiUserGenerationService } from './multiuser-generation-service';

const ALICE = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
const CONVERSATION = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

class HeldProvider implements Provider {
  readonly requests: ProviderChatRequest[] = [];
  readonly started = deferred();
  readonly release = deferred();
  readonly finished = deferred();
  emitPartial = false;

  async listModels(): Promise<ModelInfo[]> {
    return [{ id: 'model' }];
  }

  async streamChat(
    request: ProviderChatRequest,
    callbacks: ProviderStreamCallbacks,
  ): Promise<void> {
    this.requests.push(request);
    if (this.emitPartial) callbacks.onContent('partial');
    this.started.resolve();
    await this.release.promise;
    this.finished.resolve();
  }

  async cancel(): Promise<void> {}
}

interface Fixture {
  directory: string;
  users: UserRegistry;
  conversations: MultiUserConversationService;
  generations: MultiUserGenerationService;
  provider: HeldProvider;
  close(): Promise<void>;
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
});

async function fixture(): Promise<Fixture> {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase4-multiuser-'));
  const paths = new DataPaths(directory);
  const logger = createNullLogger();
  const users = new UserRegistry({ paths, logger, passwordHasher: new FastPasswordHasher() });
  const conversations = new MultiUserConversationService({ paths, users, logger });
  const provider = new HeldProvider();
  const generations = new MultiUserGenerationService({
    conversations,
    provider,
    logger,
    housekeepingEnabled: false,
  });
  users.setPrivilegeChangeHandler(async (change) => {
    if (change.current.status === 'disabled') await generations.cancelUser(change.current.id);
  });
  const result: Fixture = {
    directory,
    users,
    conversations,
    generations,
    provider,
    async close() {
      provider.release.resolve();
      await generations.closeAsync();
      await rm(directory, { recursive: true, force: true });
    },
  };
  fixtures.push(result);
  await users.initialize();
  await generations.initialize();
  return result;
}

async function createUser(ctx: Fixture, id: string, username: string): Promise<void> {
  await ctx.users.createUser({ id, username, password: 'secret', adoptExistingDirectory: true });
}

async function expectCode(promise: Promise<unknown>, code: ErrorCode): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

async function noDurableGenerationArtifacts(directory: string): Promise<void> {
  await expect(lstat(path.join(directory, '_system', 'generations'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
}

describe('multiuser ownership boundaries', () => {
  it('INV-15: conversation read/write/delete are isolated even for equal UUIDs', async () => {
    const ctx = await fixture();
    await createUser(ctx, ALICE, 'alice');
    await createUser(ctx, BOB, 'bob');
    await ctx.conversations.createConversation(ALICE, {
      id: CONVERSATION,
      title: 'Alice private',
    });
    await ctx.conversations.createConversation(BOB, {
      id: CONVERSATION,
      title: 'Bob private',
    });
    expect((await ctx.conversations.listConversations(BOB))[0]?.title).toBe('Bob private');
    // The equal id exists in both isolated directories. Use a second Alice-only
    // id for the actual cross-user assertions.
    const aliceOnly = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    await ctx.conversations.createConversation(ALICE, { id: aliceOnly, title: 'Alice only' });
    await expectCode(ctx.conversations.readConversation(BOB, aliceOnly), ErrorCode.NOT_FOUND);
    await expectCode(
      ctx.conversations.renameConversation(BOB, aliceOnly, 'stolen'),
      ErrorCode.NOT_FOUND,
    );
    await expectCode(ctx.conversations.deleteConversation(BOB, aliceOnly), ErrorCode.NOT_FOUND);
    expect((await ctx.conversations.readConversation(ALICE, aliceOnly)).conversation.title).toBe(
      'Alice only',
    );
    await expectCode(
      ctx.conversations.readConversation('33333333-3333-3333-3333-333333333333', aliceOnly),
      ErrorCode.NOT_FOUND,
    );
    await expect(
      lstat(path.join(ctx.directory, '33333333-3333-3333-3333-333333333333')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('INV-15: generation owner is recorded and observe/snapshot/cancel are isolated', async () => {
    const ctx = await fixture();
    await createUser(ctx, ALICE, 'alice');
    await createUser(ctx, BOB, 'bob');
    await ctx.conversations.createConversation(ALICE, { id: CONVERSATION });
    const created = await ctx.generations.startConversation(ALICE, {
      conversationId: CONVERSATION,
      model: 'model',
      content: 'alice generation',
    });
    await ctx.provider.started.promise;
    expect((await ctx.generations.getRecord(ALICE, created.generationId)).ownerId).toBe(ALICE);
    await expectCode(
      ctx.generations.getSnapshot(BOB, created.generationId),
      ErrorCode.GENERATION_NOT_FOUND,
    );
    await expectCode(
      ctx.generations.observe(BOB, created.generationId, { send: () => undefined }),
      ErrorCode.GENERATION_NOT_FOUND,
    );
    await expectCode(
      ctx.generations.cancel(BOB, created.generationId),
      ErrorCode.GENERATION_NOT_FOUND,
    );
    await expectCode(
      ctx.generations.startConversation(BOB, {
        conversationId: CONVERSATION,
        model: 'model',
        content: 'cross-user append',
      }),
      ErrorCode.NOT_FOUND,
    );
    const cancelled = await ctx.generations.cancel(ALICE, created.generationId);
    expect(cancelled.state).toBe(GenerationState.CANCELLED);
    ctx.provider.release.resolve();
    await ctx.provider.finished.promise;
  });
});

describe('Phase 4 disable arbitration', () => {
  it('INV-05/INV-17: disable-first cancellation emits once and creates no durable artifacts', async () => {
    const ctx = await fixture();
    await createUser(ctx, ALICE, 'alice');
    await ctx.conversations.createConversation(ALICE, { id: CONVERSATION });
    ctx.provider.emitPartial = true;
    const created = await ctx.generations.startConversation(ALICE, {
      conversationId: CONVERSATION,
      model: 'model',
      content: 'hold',
    });
    await ctx.provider.started.promise;
    const terminals: GenerationSseEvent[] = [];
    await ctx.generations.observe(ALICE, created.generationId, {
      send(event) {
        if (event.event === 'terminal') terminals.push(event);
      },
    });
    await ctx.users.setStatus(ALICE, 'disabled');
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.data).toMatchObject({ state: GenerationState.CANCELLED });
    ctx.provider.release.resolve();
    await ctx.provider.finished.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(terminals).toHaveLength(1);
    const storage = await ctx.conversations.storageForUser(ALICE);
    const saved = await storage.read(CONVERSATION);
    expect(saved.conversation.messages.at(-1)).toMatchObject({
      type: 'assistant',
      status: 'cancelled',
      body: 'partial',
    });
    await noDurableGenerationArtifacts(ctx.directory);
  });

  it('INV-05/INV-17: completion-first wins over disable and emits once without checkpoints', async () => {
    const ctx = await fixture();
    await createUser(ctx, ALICE, 'alice');
    await ctx.conversations.createConversation(ALICE, { id: CONVERSATION });
    ctx.provider.emitPartial = true;
    const created = await ctx.generations.startConversation(ALICE, {
      conversationId: CONVERSATION,
      model: 'model',
      content: 'complete',
    });
    await ctx.provider.started.promise;
    const terminals: GenerationSseEvent[] = [];
    await ctx.generations.observe(ALICE, created.generationId, {
      send(event) {
        if (event.event === 'terminal') terminals.push(event);
      },
    });
    const storage = await ctx.conversations.storageForUser(ALICE);
    const readLocked = storage.readLocked.bind(storage);
    const parentReadStarted = deferred();
    const allowParentRead = deferred();
    let intercept = true;
    storage.readLocked = async (conversationId) => {
      if (intercept) {
        intercept = false;
        parentReadStarted.resolve();
        await allowParentRead.promise;
      }
      return readLocked(conversationId);
    };
    ctx.provider.release.resolve();
    await parentReadStarted.promise;
    const disabling = ctx.users.setStatus(ALICE, 'disabled');
    allowParentRead.resolve();
    await disabling;
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.data).toMatchObject({ state: GenerationState.COMPLETED });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(terminals).toHaveLength(1);
    const saved = await storage.read(CONVERSATION);
    expect(saved.conversation.messages.at(-1)).toMatchObject({
      type: 'assistant',
      status: 'complete',
      body: 'partial',
    });
    expect(await readFile(storage.paths.conversationPath(CONVERSATION), 'utf8')).toContain(
      'status=complete',
    );
    await noDurableGenerationArtifacts(ctx.directory);
  });
});
