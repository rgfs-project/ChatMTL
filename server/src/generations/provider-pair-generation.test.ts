import { readFile } from 'node:fs/promises';

import { afterEach, describe, expect, it } from 'vitest';

import type { AssistantBlock, ToolBlock } from '@shared/conversation';
import { ErrorCode } from '@shared/errors';
import { GenerationState, isGenerationSnapshot } from '@shared/generation';

import { ProviderError } from '../providers/errors';
import { ProviderRegistry } from '../providers/registry';
import {
  cleanupProviderPairFixtures,
  createProviderPairFixture,
  deferred,
  expectAppError,
  PAIR_CONVERSATION,
  PAIR_OTHER,
  pairUuid,
  terminal,
} from '../testing/provider-pair-fixture';
import { PersistentGenerationManager } from './persistent-generation-manager';

afterEach(cleanupProviderPairFixtures);

describe('Phase 5 provider/model pair generation (INV-18)', () => {
  it('accepts a valid pair and fills canonical assistant provider/model attributes', async () => {
    const { manager, storage, a, b } = await createProviderPairFixture();
    const created = await manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'a',
      model: 'shared',
      content: 'hello A',
    });
    const event = await terminal(manager, created.generationId);
    expect(event.data).toMatchObject({
      state: GenerationState.COMPLETED,
      providerId: 'a',
      error: null,
      content: 'A-response',
    });
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(0);
    const saved = await storage.read(PAIR_CONVERSATION);
    expect(saved.conversation.messages.at(-1)).toMatchObject({
      type: 'assistant',
      provider: 'a',
      model: 'shared',
      status: 'complete',
      body: 'A-response',
    });
    expect(saved.conversation.formatVersion).toBe(1);
  });

  it('rejects an unknown provider before cap, reservation, or append', async () => {
    const { manager, storage, a, b } = await createProviderPairFixture();
    const error = await expectAppError(
      manager.startConversation({
        conversationId: PAIR_CONVERSATION,
        providerId: 'missing',
        model: 'shared',
        content: 'no append',
      }),
      ErrorCode.PROVIDER_NOT_FOUND,
    );
    expect(error.details).toEqual({ persistence: 'none' });
    expect(manager.capacityCount).toBe(0);
    expect(manager.reservationCount).toBe(0);
    expect((await storage.read(PAIR_CONVERSATION)).conversation.messages).toHaveLength(0);
    expect(a.listCalls).toBe(0);
    expect(b.listCalls).toBe(0);
  });

  it('rejects an unknown model after exactly one refresh with no cap side effects', async () => {
    const { manager, storage, a } = await createProviderPairFixture();
    const error = await expectAppError(
      manager.startConversation({
        conversationId: PAIR_CONVERSATION,
        providerId: 'a',
        model: 'missing',
        content: 'no append',
      }),
      ErrorCode.MODEL_NOT_FOUND,
    );
    expect(error.details).toEqual({ persistence: 'none' });
    expect(a.listCalls).toBe(2);
    expect(manager.capacityCount).toBe(0);
    expect(manager.reservationCount).toBe(0);
    expect((await storage.read(PAIR_CONVERSATION)).conversation.messages).toHaveLength(0);
  });

  it('rejects a cross-provider pair even when the model exists on provider A', async () => {
    const { manager, storage, a, b } = await createProviderPairFixture();
    const error = await expectAppError(
      manager.startConversation({
        conversationId: PAIR_CONVERSATION,
        providerId: 'b',
        model: 'a-only',
        content: 'wrong pair',
      }),
      ErrorCode.MODEL_NOT_FOUND,
    );
    expect(error.details).toEqual({ persistence: 'none' });
    expect(a.listCalls).toBe(0);
    expect(b.listCalls).toBe(2);
    expect(manager.capacityCount).toBe(0);
    expect((await storage.read(PAIR_CONVERSATION)).conversation.messages).toHaveLength(0);
  });

  it('preserves provider-independent A→B conversation continuity', async () => {
    const { manager, storage, a, b } = await createProviderPairFixture();
    const first = await manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'a',
      model: 'shared',
      content: 'first question',
    });
    await terminal(manager, first.generationId);
    const second = await manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'b',
      model: 'shared',
      content: 'second question',
    });
    await terminal(manager, second.generationId);
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(1);
    expect(b.requests[0]?.messages).toEqual([
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'A-response' },
      { role: 'user', content: 'second question' },
    ]);
    const assistants = (await storage.read(PAIR_CONVERSATION)).conversation.messages.filter(
      (block): block is AssistantBlock => block.type === 'assistant',
    );
    expect(assistants.map((block) => [block.provider, block.model, block.body])).toEqual([
      ['a', 'shared', 'A-response'],
      ['b', 'shared', 'B-response'],
    ]);
  });

  it('boots with an unreachable provider and reports it unavailable without append', async () => {
    const { manager, registry, storage, a } = await createProviderPairFixture();
    a.listError = new ProviderError(ErrorCode.PROVIDER_UNAVAILABLE);
    await expect(registry.initialize()).resolves.toBeUndefined();
    const groups = await registry.listProviderModels();
    expect(groups[0]).toMatchObject({ providerId: 'a', status: 'unavailable', models: [] });
    const error = await expectAppError(
      manager.startConversation({
        conversationId: PAIR_CONVERSATION,
        providerId: 'a',
        model: 'shared',
        content: 'no append',
      }),
      ErrorCode.PROVIDER_UNAVAILABLE,
    );
    expect(error.details).toEqual({ persistence: 'none' });
    expect((await storage.read(PAIR_CONVERSATION)).conversation.messages).toHaveLength(0);
  });

  it('keeps historical tool blocks transcript-only across absent/false/true capabilities and provider changes', async () => {
    const { manager, storage, a, b } = await createProviderPairFixture({
      capabilitiesA: { tools: false },
      capabilitiesB: { tools: true },
    });
    const assistantId = pairUuid(10);
    const tool: ToolBlock = {
      type: 'tool',
      id: pairUuid(11),
      assistantId,
      callId: 'call-1',
      name: 'search',
      arguments: '{"query":"old"}',
      status: 'complete',
      body: 'TOOL-SECRET-MUST-NOT-REPLAY',
    };
    await storage.appendUserMessage(PAIR_CONVERSATION, 'old question');
    await storage.withConversationLock(PAIR_CONVERSATION, () =>
      storage.appendTerminalLocked(PAIR_CONVERSATION, {
        assistant: {
          type: 'assistant',
          id: assistantId,
          body: 'old answer',
          status: 'complete',
          provider: 'old-provider',
          model: 'old-model',
        },
        tools: [tool],
        autoTitle: false,
      }),
    );

    const first = await manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'a',
      model: 'shared',
      content: 'new A question',
    });
    await terminal(manager, first.generationId);
    const second = await manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'b',
      model: 'shared',
      content: 'new B question',
    });
    await terminal(manager, second.generationId);

    for (const request of [a.requests[0], b.requests[0]]) {
      const wire = JSON.stringify(request?.messages);
      expect(wire).not.toContain('TOOL-SECRET-MUST-NOT-REPLAY');
      expect(wire).not.toContain('call-1');
      expect(wire).not.toContain('old-provider');
      expect(wire).toContain('old answer');
    }
    expect(manager.getRecord(first.generationId).capabilities.tools).toBe(false);
    expect(manager.getRecord(first.generationId).capabilitySources.tools).toBe('config');
    expect(manager.getRecord(second.generationId).capabilities.tools).toBe(true);
    expect((await storage.read(PAIR_CONVERSATION)).conversation.messages).toContainEqual(tool);
  });

  it('leaves conversations byte-identical when a provider is removed at restart', async () => {
    const fixture = await createProviderPairFixture();
    const { manager, storage, registry, b } = fixture;
    const created = await manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'a',
      model: 'shared',
      content: 'before removal',
    });
    await terminal(manager, created.generationId);
    const conversationPath = storage.paths.conversationPath(PAIR_CONVERSATION);
    const before = await readFile(conversationPath, 'utf8');
    await manager.closeAsync();
    registry.close();

    const replacementRegistry = new ProviderRegistry({
      entries: [
        {
          id: 'b',
          name: 'Provider B',
          kind: 'openai-compatible',
          baseUrl: 'http://b.provider.test',
          timeoutMs: 2_000,
          capabilities: { tools: false },
        },
      ],
      providerFactory: () => b,
    });
    let replacementId = 5_000;
    const replacement = new PersistentGenerationManager({
      providerRegistry: replacementRegistry,
      storage,
      idFactory: () => pairUuid(replacementId++),
      housekeepingEnabled: false,
    });
    try {
      await replacementRegistry.initialize();
      expect(await readFile(conversationPath, 'utf8')).toBe(before);
      await expectAppError(
        replacement.startConversation({
          conversationId: PAIR_OTHER,
          providerId: 'a',
          model: 'shared',
          content: 'removed provider',
        }),
        ErrorCode.PROVIDER_NOT_FOUND,
      );
      expect(await readFile(conversationPath, 'utf8')).toBe(before);
      expect((await storage.read(PAIR_OTHER)).conversation.messages).toHaveLength(0);
    } finally {
      await replacement.closeAsync();
      replacementRegistry.close();
    }
  });

  it('gives model errors precedence at cap with an older attempt and no append', async () => {
    const gate = deferred();
    const started = deferred();
    const fixture = await createProviderPairFixture({ cap: 1, discoveryTtlMs: 10 });
    const { manager, registry, storage, a } = fixture;
    a.onStream = async (_request, callbacks) => {
      started.resolve();
      await gate.promise;
      callbacks.onContent('A-response');
    };
    a.onCancel = () => gate.resolve();
    const first = await manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'a',
      model: 'shared',
      content: 'older attempt',
    });
    await started.promise;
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
        conversationId: PAIR_OTHER,
        providerId: 'a',
        model: 'shared',
        content: 'newer attempt',
      });
      await capWaitStarted.promise;
      a.models = [];
      await registry.refreshProviderModels('a');
      await releaseCap();
      const error = await expectAppError(submission, ErrorCode.MODEL_NOT_FOUND);
      expect(error.details).toEqual({ persistence: 'none' });
      expect(manager.capacityCount).toBe(1);
      expect(manager.reservationCount).toBe(0);
      expect((await storage.read(PAIR_OTHER)).conversation.messages).toHaveLength(0);
    } finally {
      await releaseCap();
      queue.run = originalRun;
      gate.resolve();
      await terminal(manager, first.generationId).catch(() => undefined);
      if (submission !== null) await submission.catch(() => undefined);
    }
  });

  it('fails terminally on post-acceptance invalidation with no call, actual DTO error, and partial output', async () => {
    const fixture = await createProviderPairFixture({ discoveryTtlMs: 10 });
    const { manager, storage, a } = fixture;
    const created = await manager.startConversation(
      {
        conversationId: PAIR_CONVERSATION,
        providerId: 'a',
        model: 'shared',
        content: 'accepted before invalidation',
      },
      {
        afterAccept: (accepted) => {
          a.models = [];
          fixture.setNow(Date.parse('2026-01-01T00:00:20.000Z'));
          // Model an already-emitted valid prefix before this locked dispatch.
          const record = manager.getRecord(accepted.generationId) as unknown as {
            content: string;
            contentNormalizer: { push(delta: string): void };
          };
          record.contentNormalizer.push('partial');
          record.content = 'partial';
        },
      },
    );
    const event = await terminal(manager, created.generationId);
    expect(isGenerationSnapshot(event.data)).toBe(true);
    expect(event.data).toMatchObject({
      state: GenerationState.FAILED,
      providerId: 'a',
      error: { code: ErrorCode.MODEL_NOT_FOUND },
      content: 'partial',
    });
    expect(a.requests).toHaveLength(0);
    const saved = await storage.read(PAIR_CONVERSATION);
    expect(saved.conversation.messages.at(-1)).toMatchObject({
      type: 'assistant',
      status: 'failed',
      provider: 'a',
      model: 'shared',
      body: 'partial',
    });
  });

  it('preserves partial output when the selected provider itself fails', async () => {
    const { manager, storage, a } = await createProviderPairFixture();
    a.onStream = async (_request, callbacks) => {
      callbacks.onContent('partial');
      throw new ProviderError(ErrorCode.PROVIDER_ERROR);
    };
    const created = await manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'a',
      model: 'shared',
      content: 'partial failure',
    });
    const event = await terminal(manager, created.generationId);
    expect(event.data).toMatchObject({
      state: GenerationState.FAILED,
      error: { code: ErrorCode.PROVIDER_ERROR },
      content: 'partial',
    });
    expect((await storage.read(PAIR_CONVERSATION)).conversation.messages.at(-1)).toMatchObject({
      status: 'failed',
      body: 'partial',
    });
  });
});
