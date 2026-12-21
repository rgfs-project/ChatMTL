import { afterEach, describe, expect, it } from 'vitest';

import { ErrorCode } from '@shared/errors';
import { GenerationState } from '@shared/generation';

import { ProviderError } from '../providers/errors';
import { serializeProviderChatRequest } from '../providers/types';
import {
  cleanupProviderPairFixtures,
  createProviderPairFixture,
  expectAppError,
  PAIR_CONVERSATION,
  PAIR_OTHER,
  terminal,
} from '../testing/provider-pair-fixture';

afterEach(cleanupProviderPairFixtures);

describe('Phase 5 generation capability and discovery policy', () => {
  it('uses a verified exact-body counter for initial and dispatch budget checks', async () => {
    const { manager, a } = await createProviderPairFixture({
      defaultContextTokens: 128,
      maxOutputTokens: 1,
      capabilitiesA: { requestTokenCount: true },
      evidence: { a: { requestTokenCount: 'verified' } },
    });
    a.counterResult = 1;
    const created = await manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'a',
      model: 'shared',
      content: 'x'.repeat(500),
    });
    await terminal(manager, created.generationId);
    expect(a.requests).toHaveLength(1);
    expect(a.counterCalls.length).toBeGreaterThanOrEqual(2);
    const exactBody = serializeProviderChatRequest(a.requests[0]!);
    expect(a.counterCalls).toContain(exactBody);
    expect(manager.getRecord(created.generationId).capabilitySources.requestTokenCount).toBe(
      'verified-exact-body',
    );
  });

  it('mandates fallback for unverified-true and never calls the counter', async () => {
    const { manager, storage, a } = await createProviderPairFixture({
      defaultContextTokens: 128,
      maxOutputTokens: 1,
      capabilitiesA: { requestTokenCount: true },
      evidence: { a: { requestTokenCount: 'unverified' } },
    });
    a.counterResult = 1;
    const error = await expectAppError(
      manager.startConversation({
        conversationId: PAIR_CONVERSATION,
        providerId: 'a',
        model: 'shared',
        content: 'x'.repeat(500),
      }),
      ErrorCode.CONTEXT_TOO_LARGE,
    );
    expect(error.details?.persistence).toBe('user-appended');
    expect(error.details?.userMessageId).toEqual(expect.any(String));
    expect(a.counterCalls).toHaveLength(0);
    expect(a.requests).toHaveLength(0);
    expect(manager.capacityCount).toBe(0);
    expect((await storage.read(PAIR_CONVERSATION)).conversation.messages).toHaveLength(1);
  });

  it('rejects an invalid verified-counter result and uses fallback', async () => {
    const { manager, a } = await createProviderPairFixture({
      defaultContextTokens: 128,
      maxOutputTokens: 1,
      capabilitiesA: { requestTokenCount: true },
      evidence: { a: { requestTokenCount: 'verified' } },
    });
    a.counterResult = Number.NaN;
    const error = await expectAppError(
      manager.startConversation({
        conversationId: PAIR_CONVERSATION,
        providerId: 'a',
        model: 'shared',
        content: 'x'.repeat(500),
      }),
      ErrorCode.CONTEXT_TOO_LARGE,
    );
    expect(error.details?.persistence).toBe('user-appended');
    expect(a.counterCalls.length).toBeGreaterThan(0);
    expect(a.requests).toHaveLength(0);
  });

  it('rechecks the exact body at dispatch and stops on post-acceptance overflow', async () => {
    const { manager, storage, a } = await createProviderPairFixture({
      defaultContextTokens: 128,
      maxOutputTokens: 1,
      capabilitiesA: { requestTokenCount: true },
      evidence: { a: { requestTokenCount: 'verified' } },
    });
    let calls = 0;
    a.counterResult = () => {
      calls += 1;
      return calls === 1 ? 1 : 999;
    };
    const created = await manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'a',
      model: 'shared',
      content: 'small request',
    });
    const event = await terminal(manager, created.generationId);
    expect(event.data).toMatchObject({
      state: GenerationState.FAILED,
      error: { code: ErrorCode.CONTEXT_TOO_LARGE },
    });
    expect(a.requests).toHaveLength(0);
    expect((await storage.read(PAIR_CONVERSATION)).conversation.messages.at(-1)).toMatchObject({
      status: 'failed',
      body: '',
    });
  });

  it('uses verified config contextTokens and DEFAULT_CONTEXT_TOKENS when absent/unverified', async () => {
    const fixture = await createProviderPairFixture({
      defaultContextTokens: 64,
      maxOutputTokens: 1,
      contextTokensA: 256,
    });
    const accepted = await fixture.manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'a',
      model: 'shared',
      content: 'x'.repeat(300),
    });
    await terminal(fixture.manager, accepted.generationId);
    expect(fixture.a.requests).toHaveLength(1);
    expect(fixture.manager.getRecord(accepted.generationId).contextTokens).toBe(256);

    // B also advertises 8192 in discovery, but that value is UNVERIFIED and
    // cannot replace the 64-token default.
    const error = await expectAppError(
      fixture.manager.startConversation({
        conversationId: PAIR_OTHER,
        providerId: 'b',
        model: 'shared',
        content: 'x'.repeat(300),
      }),
      ErrorCode.CONTEXT_TOO_LARGE,
    );
    expect(error.details?.persistence).toBe('user-appended');
    expect(fixture.b.requests).toHaveLength(0);
  });

  it('uses discovery context only when its contract evidence is verified', async () => {
    const { manager, b } = await createProviderPairFixture({
      defaultContextTokens: 64,
      maxOutputTokens: 1,
      evidence: { b: { discoveryContextTokens: 'verified' } },
    });
    const created = await manager.startConversation({
      conversationId: PAIR_CONVERSATION,
      providerId: 'b',
      model: 'shared',
      content: 'x'.repeat(300),
    });
    await terminal(manager, created.generationId);
    expect(manager.getRecord(created.generationId).contextTokens).toBe(8192);
    expect(manager.getRecord(created.generationId).capabilitySources.contextTokens).toBe(
      'discovery',
    );
    expect(b.requests).toHaveLength(1);
  });

  it('maps discovery timeout exactly with persistence none and no append', async () => {
    const { manager, storage, a } = await createProviderPairFixture();
    a.listError = new ProviderError(ErrorCode.PROVIDER_TIMEOUT);
    const error = await expectAppError(
      manager.startConversation({
        conversationId: PAIR_CONVERSATION,
        providerId: 'a',
        model: 'shared',
        content: 'no append',
      }),
      ErrorCode.PROVIDER_TIMEOUT,
    );
    expect(error.status).toBe(504);
    expect(error.details).toEqual({ persistence: 'none' });
    expect(manager.capacityCount).toBe(0);
    expect((await storage.read(PAIR_CONVERSATION)).conversation.messages).toHaveLength(0);
  });

  it('maps malformed discovery exactly with persistence none and no append', async () => {
    const { manager, storage, a } = await createProviderPairFixture();
    a.models = { data: [{ id: 'not-an-array-at-the-adapter-boundary' }] };
    const error = await expectAppError(
      manager.startConversation({
        conversationId: PAIR_CONVERSATION,
        providerId: 'a',
        model: 'shared',
        content: 'no append',
      }),
      ErrorCode.PROVIDER_ERROR,
    );
    expect(error.status).toBe(502);
    expect(error.details).toEqual({ persistence: 'none' });
    expect(manager.capacityCount).toBe(0);
    expect((await storage.read(PAIR_CONVERSATION)).conversation.messages).toHaveLength(0);
  });
});
