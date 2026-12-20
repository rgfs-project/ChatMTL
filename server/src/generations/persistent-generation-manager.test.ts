import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ErrorCode } from '@shared/errors';
import { GenerationState, type GenerationSseEvent } from '@shared/generation';
import type { ModelInfo } from '@shared/generation';

import { AppError } from '../errors/app-error';
import { createNullLogger } from '../logger';
import { ProviderError } from '../providers/errors';
import {
  serializeProviderChatRequest,
  type Provider,
  type ProviderChatRequest,
  type ProviderStreamCallbacks,
} from '../providers/types';
import { ConversationStorage } from '../storage/conversation-storage';
import {
  GenerationCapCoordinator,
  PersistentGenerationManager,
  type PersistentGenerationManagerOptions,
} from './persistent-generation-manager';

const USER = '00000000-0000-0000-0000-000000000000';
const CONVERSATION = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const THIRD = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const OTHER_USER = '99999999-9999-9999-9999-999999999999';

function uuid(value: number): string {
  return `00000000-0000-0000-0000-${value.toString(16).padStart(12, '0')}`;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeProvider implements Provider {
  models: ModelInfo[] = [{ id: 'model' }];
  readonly requests: ProviderChatRequest[] = [];
  readonly cancelled: string[] = [];
  readonly started = deferred();
  onStream:
    ((request: ProviderChatRequest, callbacks: ProviderStreamCallbacks) => Promise<void>) | null =
    null;
  onCancel: (() => void) | null = null;

  async listModels(): Promise<ModelInfo[]> {
    return this.models.map((model) => ({ ...model }));
  }

  async streamChat(
    request: ProviderChatRequest,
    callbacks: ProviderStreamCallbacks,
  ): Promise<void> {
    this.requests.push(request);
    this.started.resolve();
    if (this.onStream !== null) {
      await this.onStream(request, callbacks);
      return;
    }
    callbacks.onReasoning('reasoning');
    callbacks.onContent('answer');
  }

  async cancel(requestId: string): Promise<void> {
    this.cancelled.push(requestId);
    this.onCancel?.();
  }
}

interface Fixture {
  directory: string;
  storage: ConversationStorage;
  manager: PersistentGenerationManager;
  provider: FakeProvider;
  setNow(value: number): void;
  cleanup(): Promise<void>;
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

async function fixture(
  options: Partial<PersistentGenerationManagerOptions> = {},
): Promise<Fixture> {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase3-generation-'));
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  let storageId = 1;
  const storage = new ConversationStorage({
    dataDir: directory,
    localUserId: USER,
    logger: createNullLogger(),
    now: () => now,
    idFactory: () => uuid(storageId++),
  });
  await storage.initialize();
  await storage.createConversation({ id: CONVERSATION });
  await storage.createConversation({ id: OTHER });
  await storage.createConversation({ id: THIRD });
  const provider = new FakeProvider();
  let managerId = 1000;
  const manager = new PersistentGenerationManager({
    provider,
    storage,
    logger: createNullLogger(),
    now: () => now,
    idFactory: () => uuid(managerId++),
    retentionMs: 3_600_000,
    housekeepingEnabled: false,
    ...options,
  });
  const result: Fixture = {
    directory,
    storage,
    manager,
    provider,
    setNow(value: number) {
      now = value;
    },
    async cleanup() {
      provider.onCancel?.();
      await manager.closeAsync();
      await rm(directory, { recursive: true, force: true });
    },
  };
  fixtures.push(result);
  return result;
}

async function terminal(
  manager: PersistentGenerationManager,
  id: string,
): Promise<GenerationSseEvent> {
  const waiter = deferred<GenerationSseEvent>();
  const observation = manager.observe(id, {
    send(event) {
      if (event.event === 'terminal') waiter.resolve(event);
    },
  });
  if (observation.terminal) return manager.terminalEvent(id);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      waiter.promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for terminal')), 2_000);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function expectAppError(promise: Promise<unknown>, code: ErrorCode) {
  try {
    await promise;
    expect.unreachable(`Expected ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    return error as AppError;
  }
}

describe('persistent generation acceptance and canonical output', () => {
  it('INV-08: user is durable at acceptance and provider uses server-assembled history', async () => {
    const { manager, storage, provider } = await fixture();
    const gate = deferred();
    provider.onStream = async (_request, callbacks) => {
      await gate.promise;
      callbacks.onReasoning('reasoning');
      callbacks.onContent('answer');
    };
    provider.onCancel = () => gate.resolve();
    let responseAttempted = false;
    const created = await manager.startConversation(
      { conversationId: CONVERSATION, model: 'model', content: 'hello' },
      {
        afterAccept: () => {
          responseAttempted = true;
        },
      },
    );
    expect(created.userMessageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(responseAttempted).toBe(true);
    const atAcceptance = await storage.read(CONVERSATION);
    expect(atAcceptance.conversation.messages.map((message) => message.type)).toEqual(['user']);
    gate.resolve();
    const event = await terminal(manager, created.generationId);
    expect(event.data).toMatchObject({ state: GenerationState.COMPLETED });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages).toEqual([{ role: 'user', content: 'hello' }]);
    const accepted = manager.getRecord(created.generationId);
    expect(accepted.serializedRequest).toBe(serializeProviderChatRequest(accepted.request));
    const saved = await storage.read(CONVERSATION);
    expect(saved.conversation.messages.map((message) => message.type)).toEqual([
      'user',
      'reasoning',
      'assistant',
    ]);
    expect(saved.conversation.messages.at(-1)).toMatchObject({
      id: created.assistantMessageId,
      body: 'answer',
      status: 'complete',
    });
  });

  it('INV-05/INV-08: acceptance converts under the conversation lock before response and provider', async () => {
    const { manager, storage, provider } = await fixture();
    let lockDepth = 0;
    const withLock = storage.withConversationLock.bind(storage);
    storage.withConversationLock = async <T>(
      conversationId: string,
      operation: () => Promise<T> | T,
    ): Promise<T> =>
      withLock(conversationId, async () => {
        lockDepth += 1;
        try {
          return await operation();
        } finally {
          lockDepth -= 1;
        }
      });
    const queue = manager.coordinator.queue;
    const originalRun = queue.run.bind(queue);
    let acceptedUnderLock: boolean | null = null;
    queue.run = (async (operation: () => unknown) => {
      const before = manager.size;
      const result = await originalRun(operation);
      if (manager.size > before) acceptedUnderLock = lockDepth > 0;
      return result;
    }) as typeof queue.run;
    let responseLockDepth = -1;
    let providerLockDepth = -1;
    provider.onStream = async (_request, callbacks) => {
      providerLockDepth = lockDepth;
      callbacks.onContent('ok');
    };

    const created = await manager.startConversation(
      { conversationId: CONVERSATION, model: 'model', content: 'hello' },
      {
        afterAccept: () => {
          responseLockDepth = lockDepth;
        },
      },
    );
    await terminal(manager, created.generationId);
    expect(acceptedUnderLock).toBe(true);
    expect(responseLockDepth).toBe(0);
    expect(providerLockDepth).toBe(0);
    expect(lockDepth).toBe(0);
  });

  it('INV-06: persistent observer removal never cancels accepted work', async () => {
    const gate = deferred();
    const { manager, provider } = await fixture();
    provider.onStream = async () => gate.promise;
    provider.onCancel = () => gate.resolve();
    const created = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'hello',
    });
    await provider.started.promise;
    const observer = { send: () => undefined };
    const observation = manager.observe(created.generationId, observer);
    expect(observation.terminal).toBe(false);
    manager.unobserve(created.generationId, observer);
    expect(provider.cancelled).toEqual([]);
    gate.resolve();
    expect((await terminal(manager, created.generationId)).data).toMatchObject({
      state: GenerationState.COMPLETED,
    });
    expect(provider.cancelled).toEqual([]);
  });

  it('INV-05: a lost acceptance response does not delay accepted provider work', async () => {
    const { manager, provider } = await fixture();
    const created = await manager.startConversation(
      { conversationId: CONVERSATION, model: 'model', content: 'hello' },
      { afterAccept: () => new Promise<void>(() => undefined) },
    );
    await provider.started.promise;
    await terminal(manager, created.generationId);
    expect(provider.requests).toHaveLength(1);
  });

  it('INV-07: normalizes split deltas before live output and canonical persistence', async () => {
    const { manager, provider, storage } = await fixture();
    provider.onStream = async (_request, callbacks) => {
      callbacks.onContent('a\n');
      callbacks.onContent('\n');
      callbacks.onContent('b\n');
      callbacks.onReasoning('r\r');
      callbacks.onReasoning('\n');
      callbacks.onReasoning('x');
    };
    const created = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'hello',
    });
    await terminal(manager, created.generationId);
    expect(manager.getSnapshot(created.generationId).content).toBe('a\n\nb');
    expect(manager.getSnapshot(created.generationId).reasoning).toBe('r\nx');
    const saved = await storage.read(CONVERSATION);
    expect(saved.conversation.messages.at(-1)?.body).toBe('a\n\nb');
  });

  it('INV-08: initial 422 retains only the durable user and releases reservation', async () => {
    const { manager, storage, provider } = await fixture({
      defaultContextTokens: 1,
      maxOutputTokens: 1,
    });
    const error = await expectAppError(
      manager.startConversation({
        conversationId: CONVERSATION,
        model: 'model',
        content: 'x'.repeat(1000),
      }),
      ErrorCode.CONTEXT_TOO_LARGE,
    );
    expect(error.details).toEqual({
      persistence: 'user-appended',
      userMessageId: expect.any(String),
    });
    expect(manager.size).toBe(0);
    expect(manager.reservationCount).toBe(0);
    expect(provider.requests).toHaveLength(0);
    const saved = await storage.read(CONVERSATION);
    expect(saved.conversation.messages).toHaveLength(1);
    expect(saved.conversation.messages[0]?.type).toBe('user');
  });

  it('INV-08: initial budget assembly is lock-held and precedes acceptance, 202, and provider stream', async () => {
    const { manager, storage, provider } = await fixture({
      defaultContextTokens: 1,
      maxOutputTokens: 1,
    });
    let lockDepth = 0;
    let promptReadUnderLock = false;
    let promptReadOutsideLock = false;
    const withLock = storage.withConversationLock.bind(storage);
    storage.withConversationLock = async <T>(
      conversationId: string,
      operation: () => Promise<T> | T,
    ): Promise<T> =>
      withLock(conversationId, async () => {
        lockDepth += 1;
        try {
          return await operation();
        } finally {
          lockDepth -= 1;
        }
      });
    const appendUser = storage.appendUserMessageLocked.bind(storage);
    storage.appendUserMessageLocked = async (conversationId, content, messageId) => {
      const result = await appendUser(conversationId, content, messageId);
      const messages = result.conversation.messages;
      Object.defineProperty(result.conversation, 'messages', {
        configurable: true,
        enumerable: true,
        get() {
          if (lockDepth > 0) promptReadUnderLock = true;
          else promptReadOutsideLock = true;
          return messages;
        },
      });
      return result;
    };
    let acceptanceAttempts = 0;

    const error = await expectAppError(
      manager.startConversation(
        { conversationId: CONVERSATION, model: 'model', content: 'x'.repeat(1000) },
        {
          afterAccept: () => {
            acceptanceAttempts += 1;
          },
        },
      ),
      ErrorCode.CONTEXT_TOO_LARGE,
    );
    expect(promptReadUnderLock).toBe(true);
    expect(promptReadOutsideLock).toBe(false);
    expect(lockDepth).toBe(0);
    expect(acceptanceAttempts).toBe(0);
    expect(provider.requests).toHaveLength(0);
    expect(manager.size).toBe(0);
    expect(manager.capacityCount).toBe(0);
    expect(manager.reservationCount).toBe(0);
    const saved = await storage.read(CONVERSATION);
    expect(saved.conversation.messages).toHaveLength(1);
    expect(saved.conversation.messages[0]?.id).toBe(error.details?.userMessageId);
  });

  it('INV-13: active and full cap reject without append, reservation, or victim eviction', async () => {
    const gate = deferred();
    const { manager, provider, storage } = await fixture({ cap: 1 });
    provider.onStream = async () => gate.promise;
    provider.onCancel = () => gate.resolve();
    const first = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'first',
    });
    await provider.started.promise;
    const activeError = await expectAppError(
      manager.startConversation({
        conversationId: CONVERSATION,
        model: 'model',
        content: 'second',
      }),
      ErrorCode.GENERATION_IN_PROGRESS,
    );
    expect(activeError.details).toEqual({ persistence: 'none' });
    const capError = await expectAppError(
      manager.startConversation({ conversationId: OTHER, model: 'model', content: 'second' }),
      ErrorCode.GENERATION_CAPACITY,
    );
    expect(capError.details).toEqual({ persistence: 'none' });
    const invalidError = await expectAppError(
      manager.startConversation({ conversationId: THIRD, model: 'missing', content: 'second' }),
      ErrorCode.MODEL_NOT_FOUND,
    );
    expect(invalidError.details).toEqual({ persistence: 'none' });
    expect(manager.capacityCount).toBe(1);
    expect(manager.reservationCount).toBe(0);
    expect(manager.evictedIds).toEqual([]);
    expect((await storage.read(CONVERSATION)).conversation.messages).toHaveLength(1);
    expect((await storage.read(OTHER)).conversation.messages).toHaveLength(0);
    expect((await storage.read(THIRD)).conversation.messages).toHaveLength(0);
    gate.resolve();
    await terminal(manager, first.generationId);
  });

  it('INV-13: model discovery refreshes once on a miss before any cap side effect', async () => {
    const { manager, provider, storage } = await fixture({ cap: 1 });
    let discoveries = 0;
    const listModels = provider.listModels.bind(provider);
    provider.listModels = async () => {
      discoveries += 1;
      return listModels();
    };

    const error = await expectAppError(
      manager.startConversation({ conversationId: CONVERSATION, model: 'missing', content: 'x' }),
      ErrorCode.MODEL_NOT_FOUND,
    );
    expect(error.details).toEqual({ persistence: 'none' });
    expect(discoveries).toBe(2);
    expect(manager.size).toBe(0);
    expect(manager.capacityCount).toBe(0);
    expect(manager.reservationCount).toBe(0);
    expect(provider.requests).toHaveLength(0);
    expect((await storage.read(CONVERSATION)).conversation.messages).toHaveLength(0);
  });

  it('INV-13: shared cap owners reject active work across manager instances', async () => {
    const coordinator = new GenerationCapCoordinator();
    const gate = deferred();
    const { manager, provider, storage } = await fixture({ cap: 2, coordinator });
    provider.onStream = async () => gate.promise;
    provider.onCancel = () => gate.resolve();
    const first = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'first',
    });
    await provider.started.promise;
    const secondProvider = new FakeProvider();
    let secondId = 5_000;
    const second = new PersistentGenerationManager({
      provider: secondProvider,
      storage,
      coordinator,
      cap: 2,
      housekeepingEnabled: false,
      idFactory: () => uuid(secondId++),
      logger: createNullLogger(),
    });
    try {
      const error = await expectAppError(
        second.startConversation({
          conversationId: CONVERSATION,
          model: 'model',
          content: 'second',
        }),
        ErrorCode.GENERATION_IN_PROGRESS,
      );
      expect(error.details).toEqual({ persistence: 'none' });
      expect(secondProvider.requests).toHaveLength(0);
      expect(second.size).toBe(0);
      expect(coordinator.count).toBe(1);
      expect((await storage.read(CONVERSATION)).conversation.messages).toHaveLength(1);
    } finally {
      gate.resolve();
      await terminal(manager, first.generationId);
      await second.closeAsync();
    }
  });

  it('INV-13/INV-14: two users share cap accounting but not active-work or deletion identity', async () => {
    const coordinator = new GenerationCapCoordinator();
    const firstGate = deferred();
    const secondGate = deferred();
    const {
      directory,
      manager: firstManager,
      provider: firstProvider,
      storage: firstStorage,
    } = await fixture({ cap: 2, coordinator });
    firstProvider.onStream = async () => firstGate.promise;
    firstProvider.onCancel = () => firstGate.resolve();
    const secondStorage = new ConversationStorage({
      dataDir: directory,
      localUserId: OTHER_USER,
      logger: createNullLogger(),
    });
    await secondStorage.initialize();
    await secondStorage.createConversation({ id: CONVERSATION });
    const secondProvider = new FakeProvider();
    secondProvider.onStream = async () => secondGate.promise;
    secondProvider.onCancel = () => secondGate.resolve();
    let secondId = 6_000;
    const secondManager = new PersistentGenerationManager({
      provider: secondProvider,
      storage: secondStorage,
      coordinator,
      cap: 2,
      housekeepingEnabled: false,
      idFactory: () => uuid(secondId++),
      logger: createNullLogger(),
    });
    let first: { generationId: string } | null = null;
    let second: { generationId: string } | null = null;
    try {
      first = await firstManager.startConversation({
        conversationId: CONVERSATION,
        model: 'model',
        content: 'first user',
      });
      await firstProvider.started.promise;
      second = await secondManager.startConversation({
        conversationId: CONVERSATION,
        model: 'model',
        content: 'second user',
      });
      await secondProvider.started.promise;
      expect(coordinator.count).toBe(2);
      expect(firstManager.size).toBe(1);
      expect(secondManager.size).toBe(1);

      const capacity = await expectAppError(
        firstManager.startConversation({
          conversationId: THIRD,
          model: 'model',
          content: 'over cap',
        }),
        ErrorCode.GENERATION_CAPACITY,
      );
      expect(capacity.details).toEqual({ persistence: 'none' });
      expect((await firstStorage.read(THIRD)).conversation.messages).toHaveLength(0);

      const secondTerminal = terminal(secondManager, second.generationId);
      await secondStorage.deleteConversation(CONVERSATION);
      expect((await secondTerminal).data).toMatchObject({ state: GenerationState.CANCELLED });
      expect(firstProvider.cancelled).not.toContain(first.generationId);
      expect(firstManager.getSnapshot(first.generationId).state).toBe(GenerationState.STREAMING);
      expect((await firstStorage.read(CONVERSATION)).conversation.messages).toHaveLength(1);
      await expect(secondStorage.read(CONVERSATION)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    } finally {
      firstGate.resolve();
      secondGate.resolve();
      if (first !== null) await terminal(firstManager, first.generationId).catch(() => undefined);
      if (second !== null) {
        await terminal(secondManager, second.generationId).catch(() => undefined);
      }
      await secondManager.closeAsync();
    }
  });

  it('INV-13: cap-queue revalidation returns model failure instead of stale capacity', async () => {
    const gate = deferred();
    const { manager, provider, storage } = await fixture({ cap: 1 });
    provider.onStream = async () => gate.promise;
    provider.onCancel = () => gate.resolve();
    const first = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'first',
    });
    await provider.started.promise;
    const queue = manager.coordinator.queue;
    const releaseCap = await queue.acquire('process');
    const capWaitStarted = deferred();
    const originalRun = queue.run.bind(queue);
    queue.run = ((operation: () => unknown) => {
      capWaitStarted.resolve();
      return originalRun(operation);
    }) as typeof queue.run;
    let submission: Promise<unknown> | null = null;
    try {
      submission = manager.startConversation({
        conversationId: OTHER,
        model: 'model',
        content: 'second',
      });
      await capWaitStarted.promise;
      provider.models = [];
      await releaseCap();
      const error = await expectAppError(submission, ErrorCode.MODEL_NOT_FOUND);
      expect(error.details).toEqual({ persistence: 'none' });
      expect(manager.capacityCount).toBe(1);
      expect(manager.reservationCount).toBe(0);
      expect((await storage.read(OTHER)).conversation.messages).toHaveLength(0);
    } finally {
      await releaseCap();
      queue.run = originalRun;
      provider.models = [{ id: 'model' }];
      gate.resolve();
      await terminal(manager, first.generationId);
      if (submission !== null) await submission.catch(() => undefined);
    }
  });

  it('INV-13: over-budget pre-acceptance failure retains a terminal victim', async () => {
    const { manager, provider, storage } = await fixture({
      cap: 2,
      defaultContextTokens: 100,
      maxOutputTokens: 1,
    });
    const first = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'hi',
    });
    await terminal(manager, first.generationId);
    const calls = provider.requests.length;
    const error = await expectAppError(
      manager.startConversation({
        conversationId: OTHER,
        model: 'model',
        content: 'x'.repeat(10_000),
      }),
      ErrorCode.CONTEXT_TOO_LARGE,
    );
    expect(error.details?.persistence).toBe('user-appended');
    expect(manager.size).toBe(1);
    expect(manager.capacityCount).toBe(1);
    expect(manager.evictedIds).toEqual([]);
    expect(manager.getSnapshot(first.generationId).state).toBe(GenerationState.COMPLETED);
    expect(provider.requests).toHaveLength(calls);
    expect((await storage.read(OTHER)).conversation.messages).toHaveLength(1);
  });

  it('INV-13: a full submission never synchronously evicts a terminal victim', async () => {
    const { manager, storage } = await fixture({ cap: 1 });
    const first = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'first',
    });
    await terminal(manager, first.generationId);
    const terminalAt = manager.getRecord(first.generationId).terminalAt;

    const error = await expectAppError(
      manager.startConversation({ conversationId: OTHER, model: 'model', content: 'second' }),
      ErrorCode.GENERATION_CAPACITY,
    );
    expect(error.details).toEqual({ persistence: 'none' });
    expect(manager.evictedIds).toEqual([]);
    expect(manager.capacityCount).toBe(1);
    expect(manager.reservationCount).toBe(0);
    expect(manager.getSnapshot(first.generationId).state).toBe(GenerationState.COMPLETED);
    expect(manager.getRecord(first.generationId).terminalAt).toBe(terminalAt);
    expect((await storage.read(OTHER)).conversation.messages).toHaveLength(0);
  });

  it('INV-05: dispatch-time model invalidation becomes terminal failed, not HTTP 400', async () => {
    const { manager, provider, storage } = await fixture();
    const created = await manager.startConversation(
      { conversationId: CONVERSATION, model: 'model', content: 'hello' },
      {
        afterAccept: () => {
          provider.models = [];
        },
      },
    );
    const event = await terminal(manager, created.generationId);
    expect(event.data).toMatchObject({ state: GenerationState.FAILED });
    expect(provider.requests).toHaveLength(0);
    expect(manager.getRecord(created.generationId).terminalError).toEqual({
      code: ErrorCode.MODEL_NOT_FOUND,
    });
    const saved = await storage.read(CONVERSATION);
    expect(saved.conversation.messages.at(-1)).toMatchObject({ status: 'failed' });
  });

  it('INV-07: deletion mark aborts active work and writes no assistant', async () => {
    const gate = deferred();
    const { manager, provider, storage } = await fixture();
    provider.onStream = async () => gate.promise;
    provider.onCancel = () => gate.resolve();
    const created = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'hello',
    });
    await provider.started.promise;
    const terminalPromise = terminal(manager, created.generationId);
    await storage.deleteConversation(CONVERSATION);
    const event = await terminalPromise;
    expect(event.data).toMatchObject({ state: GenerationState.CANCELLED });
    expect(provider.cancelled).toContain(created.generationId);
    await expect(storage.read(CONVERSATION)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    gate.resolve();
  });

  it('INV-05: terminal enqueue before deletion drains once without a second event', async () => {
    const { manager, storage } = await fixture();
    let terminalCount = 0;
    const created = await manager.startConversation(
      { conversationId: CONVERSATION, model: 'model', content: 'hello' },
      {
        afterAccept: (accepted) => {
          manager.observe(accepted.generationId, {
            send(event) {
              if (event.event === 'terminal') terminalCount += 1;
            },
          });
        },
      },
    );
    await terminal(manager, created.generationId);
    expect(terminalCount).toBe(1);
    await storage.deleteConversation(CONVERSATION);
    expect(terminalCount).toBe(1);
    expect(manager.getSnapshot(created.generationId).state).toBe(GenerationState.COMPLETED);
  });

  it('INV-05/INV-13: cancellation before dispatch prevents every external stream call', async () => {
    const { manager, storage, provider } = await fixture();
    const dispatchReadStarted = deferred();
    const allowDispatchRead = deferred();
    const created = await manager.startConversation(
      { conversationId: CONVERSATION, model: 'model', content: 'hello' },
      {
        afterAccept: () => {
          const readLocked = storage.readLocked.bind(storage);
          let intercepted = false;
          storage.readLocked = async (conversationId) => {
            if (!intercepted) {
              intercepted = true;
              dispatchReadStarted.resolve();
              await allowDispatchRead.promise;
            }
            return readLocked(conversationId);
          };
        },
      },
    );
    await dispatchReadStarted.promise;
    const cancelling = manager.cancel(created.generationId);
    allowDispatchRead.resolve();
    const snapshot = await cancelling;
    expect(snapshot.state).toBe(GenerationState.CANCELLED);
    expect(provider.requests).toHaveLength(0);
    const saved = await storage.read(CONVERSATION);
    expect(saved.conversation.messages.at(-1)).toMatchObject({
      type: 'assistant',
      status: 'cancelled',
    });
  });

  it('INV-07: terminal freeze precedes the parent read and drops late provider deltas', async () => {
    const { manager, storage, provider } = await fixture();
    const streaming = deferred();
    const releaseProvider = deferred();
    const lateEmitted = deferred();
    provider.onStream = async (_request, callbacks) => {
      callbacks.onContent('prefix');
      streaming.resolve();
      await releaseProvider.promise;
      callbacks.onContent('late');
      lateEmitted.resolve();
    };
    const created = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'hello',
    });
    await streaming.promise;
    const parentReadStarted = deferred();
    const allowParentRead = deferred();
    const readLocked = storage.readLocked.bind(storage);
    let intercepted = true;
    storage.readLocked = async (conversationId) => {
      if (intercepted) {
        intercepted = false;
        parentReadStarted.resolve();
        await allowParentRead.promise;
      }
      return readLocked(conversationId);
    };

    const cancelling = manager.cancel(created.generationId);
    await parentReadStarted.promise;
    releaseProvider.resolve();
    await lateEmitted.promise;
    expect(manager.getSnapshot(created.generationId).content).toBe('prefix');
    allowParentRead.resolve();
    const snapshot = await cancelling;
    expect(snapshot.content).toBe('prefix');
    const saved = await storage.read(CONVERSATION);
    expect(saved.conversation.messages.at(-1)).toMatchObject({
      type: 'assistant',
      body: 'prefix',
      status: 'cancelled',
    });
  });

  it('INV-07: maps provider failure and timeout to canonical assistant statuses', async () => {
    const { manager, storage, provider } = await fixture();
    provider.onStream = async () => {
      throw new ProviderError(ErrorCode.PROVIDER_ERROR);
    };
    const failed = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'failure',
    });
    await terminal(manager, failed.generationId);
    expect((await storage.read(CONVERSATION)).conversation.messages.at(-1)).toMatchObject({
      type: 'assistant',
      status: 'failed',
    });

    provider.onStream = async () => {
      throw new ProviderError(ErrorCode.PROVIDER_TIMEOUT);
    };
    const timedOut = await manager.startConversation({
      conversationId: OTHER,
      model: 'model',
      content: 'timeout',
    });
    await terminal(manager, timedOut.generationId);
    expect((await storage.read(OTHER)).conversation.messages.at(-1)).toMatchObject({
      type: 'assistant',
      status: 'timed_out',
    });
  });

  it('INV-05/INV-07: crash before terminal Markdown leaves the user unanswered', async () => {
    const { manager, storage, provider } = await fixture();
    provider.onStream = async () => new Promise<void>(() => undefined);
    const created = await manager.startConversation(
      { conversationId: CONVERSATION, model: 'model', content: 'hello' },
      {
        afterAccept: () => manager.simulateProcessCrash(),
      },
    );
    expect(created.generationId).toBeTruthy();
    const saved = await storage.read(CONVERSATION);
    expect(saved.conversation.messages.map((message) => message.type)).toEqual(['user']);
    expect(() => manager.getSnapshot(created.generationId)).toThrow(AppError);
  });
});

describe('terminal timestamps and independent housekeeping', () => {
  it('INV-13: rejects invalid terminalAt values and never expires or cancels nonterminal records', async () => {
    const gate = deferred();
    const { manager, provider, setNow } = await fixture({ retentionMs: 0 });
    provider.onStream = async () => gate.promise;
    provider.onCancel = () => gate.resolve();
    const created = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'hello',
    });
    await provider.started.promise;
    const record = manager.getRecord(created.generationId) as { terminalAt?: unknown };
    setNow(Date.parse('2026-01-01T00:00:00.000Z'));
    await manager.runHousekeeping();
    expect(manager.size).toBe(1);
    record.terminalAt = 1;
    await manager.runHousekeeping();
    expect(manager.size).toBe(1);
    expect(manager.getSnapshot(created.generationId).state).toBe(GenerationState.STREAMING);
    expect(provider.cancelled).toEqual([]);

    for (const invalid of [
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '1000',
      null,
    ]) {
      record.terminalAt = invalid;
      await expect(manager.runHousekeeping()).rejects.toThrow(/terminalAt/);
      expect(manager.size).toBe(1);
      expect(manager.evictedIds).toEqual([]);
      expect(provider.cancelled).toEqual([]);
    }
    record.terminalAt = 1;
    gate.resolve();
    await terminal(manager, created.generationId);
  });

  it('INV-13: housekeeping evicts only the oldest eligible terminal, including prior own work', async () => {
    const { manager, provider, setNow } = await fixture({ retentionMs: 1_000 });
    const first = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'one',
    });
    await terminal(manager, first.generationId);
    const firstAt = manager.getRecord(first.generationId).terminalAt;
    expect(firstAt).toBeDefined();
    setNow((firstAt ?? 0) + 1_000);
    const second = await manager.startConversation({
      conversationId: OTHER,
      model: 'model',
      content: 'two',
    });
    await terminal(manager, second.generationId);
    const secondAt = manager.getRecord(second.generationId).terminalAt;
    expect(secondAt).toBe((firstAt ?? 0) + 1_000);

    await manager.runHousekeeping();
    expect(manager.evictedIds).toEqual([first.generationId]);
    expect(manager.getSnapshot(second.generationId).state).toBe(GenerationState.COMPLETED);
    expect(manager.getRecord(second.generationId).terminalAt).toBe(secondAt);
    expect(provider.cancelled).toEqual([]);
  });

  it('INV-13: uses milliseconds and UUID lexicographic tie-breaking for terminal eviction', async () => {
    const { manager, setNow } = await fixture({ retentionMs: 0 });
    const first = await manager.startConversation({
      conversationId: CONVERSATION,
      model: 'model',
      content: 'one',
    });
    await terminal(manager, first.generationId);
    const second = await manager.startConversation({
      conversationId: OTHER,
      model: 'model',
      content: 'two',
    });
    await terminal(manager, second.generationId);
    const firstAt = manager.getRecord(first.generationId).terminalAt;
    const secondAt = manager.getRecord(second.generationId).terminalAt;
    expect(firstAt).toBe(secondAt);
    expect(Number.isSafeInteger(firstAt)).toBe(true);
    expect((firstAt ?? -1) >= 0).toBe(true);
    setNow((firstAt ?? 0) + 1);
    await manager.runHousekeeping();
    const expected = [first.generationId, second.generationId].sort();
    expect(manager.evictedIds).toEqual(expected);
  });
});
