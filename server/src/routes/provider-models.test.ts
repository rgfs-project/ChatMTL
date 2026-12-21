import supertest from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import type { PublicUser } from '@shared/auth';
import { ErrorCode } from '@shared/errors';
import { GenerationState, isGenerationSnapshot } from '@shared/generation';

import { createApp } from '../app';
import { SingleUserPersistentGenerationService } from '../generations/generation-service';
import { createNullLogger } from '../logger';
import { createTestAuthMiddleware } from '../testing/auth';
import {
  cleanupProviderPairFixtures,
  createProviderPairFixture,
  PAIR_CONVERSATION,
  PAIR_USER,
  terminal,
  type ProviderPairFixtureOptions,
} from '../testing/provider-pair-fixture';

const TEST_USER: PublicUser = {
  id: PAIR_USER,
  username: 'pair-routes',
  role: 'user',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

afterEach(cleanupProviderPairFixtures);

async function routeFixture(options: ProviderPairFixtureOptions = {}) {
  const pair = await createProviderPairFixture(options);
  const generationManager = new SingleUserPersistentGenerationService(pair.manager, PAIR_USER);
  const app = createApp(createNullLogger(), {
    generationManager,
    providerRegistry: pair.registry,
    auth: createTestAuthMiddleware(TEST_USER),
  });
  return { ...pair, app, generationManager };
}

describe('authenticated Phase 5 provider/model routes', () => {
  it('lists non-sensitive providers and grouped models without apiKey or baseUrl', async () => {
    const { app } = await routeFixture();
    const providers = await supertest(app).get('/api/providers').expect(200);
    const models = await supertest(app).get('/api/models').expect(200);
    expect(providers.body.providers.map((provider: { id: string }) => provider.id)).toEqual([
      'a',
      'b',
    ]);
    expect(models.body.providers.map((group: { providerId: string }) => group.providerId)).toEqual([
      'a',
      'b',
    ]);
    expect(models.body.providers[0]).toMatchObject({
      providerId: 'a',
      status: 'ready',
      stale: false,
      models: [{ id: 'shared' }, { id: 'a-only' }],
    });
    for (const provider of providers.body.providers) {
      expect(provider).not.toHaveProperty('apiKey');
      expect(provider).not.toHaveProperty('baseUrl');
    }
    const exposed = JSON.stringify({ providers: providers.body, models: models.body });
    expect(exposed).not.toContain('pair-secret');
    expect(exposed).not.toContain('provider.test');
  });

  it('requires Phase 4 authentication for both new reading surfaces', async () => {
    const pair = await createProviderPairFixture();
    const app = createApp(createNullLogger(), {
      generationManager: new SingleUserPersistentGenerationService(pair.manager, PAIR_USER),
      providerRegistry: pair.registry,
    });
    for (const path of ['/api/providers', '/api/models']) {
      const response = await supertest(app).get(path).expect(401);
      expect(response.body.error.code).toBe(ErrorCode.UNAUTHENTICATED);
    }
  });

  it('returns grouped stale last-good models after a refresh failure', async () => {
    const fixture = await routeFixture({ discoveryTtlMs: 10 });
    await supertest(fixture.app).get('/api/models').expect(200);
    fixture.setNow(Date.parse('2026-01-01T00:00:20.000Z'));
    fixture.a.listError = new Error('sensitive discovery failure');
    const response = await supertest(fixture.app).get('/api/models').expect(200);
    expect(response.body.providers[0]).toMatchObject({
      providerId: 'a',
      status: 'stale',
      stale: true,
      models: [{ id: 'shared' }, { id: 'a-only' }],
    });
    expect(JSON.stringify(response.body)).not.toContain('sensitive discovery failure');
    // Settle the deduped background failure before fixture teardown.
    await expect(fixture.registry.refreshProviderModels('a')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
  });

  it('accepts a valid pair over HTTP and returns its provider-aware snapshot', async () => {
    const { app, manager, a } = await routeFixture();
    const created = await supertest(app)
      .post('/api/generations')
      .send({ conversationId: PAIR_CONVERSATION, providerId: 'a', model: 'shared', content: 'hi' })
      .expect(202);
    expect(Object.keys(created.body).sort()).toEqual([
      'assistantMessageId',
      'generationId',
      'userMessageId',
    ]);
    await terminal(manager, created.body.generationId);
    const snapshot = await supertest(app)
      .get(`/api/generations/${created.body.generationId}`)
      .expect(200);
    expect(isGenerationSnapshot(snapshot.body)).toBe(true);
    expect(snapshot.body).toMatchObject({
      state: GenerationState.COMPLETED,
      providerId: 'a',
      error: null,
      content: 'A-response',
    });
    expect(a.requests).toHaveLength(1);
    expect(JSON.stringify(snapshot.body)).not.toContain('pair-secret');
  });

  it.each([
    {
      name: 'unknown provider',
      providerId: 'missing',
      model: 'shared',
      code: ErrorCode.PROVIDER_NOT_FOUND,
    },
    { name: 'unknown model', providerId: 'a', model: 'missing', code: ErrorCode.MODEL_NOT_FOUND },
    {
      name: 'cross-provider mismatch',
      providerId: 'b',
      model: 'a-only',
      code: ErrorCode.MODEL_NOT_FOUND,
    },
  ])('returns a safe pre-append error for $name', async ({ providerId, model, code }) => {
    const { app, manager, storage } = await routeFixture();
    const response = await supertest(app)
      .post('/api/generations')
      .send({ conversationId: PAIR_CONVERSATION, providerId, model, content: 'no append' })
      .expect(400);
    expect(response.body.error.code).toBe(code);
    expect(response.body.error.details).toEqual({ persistence: 'none' });
    expect(manager.capacityCount).toBe(0);
    expect(manager.reservationCount).toBe(0);
    expect((await storage.read(PAIR_CONVERSATION)).conversation.messages).toHaveLength(0);
    expect(JSON.stringify(response.body)).not.toContain('pair-secret');
  });

  it('keeps the accepted 202 and reports dispatch invalidation only in the terminal DTO', async () => {
    const { app, manager, a } = await routeFixture({ discoveryTtlMs: 0 });
    a.onList = () => {
      // initial validation, cap-queue revalidation, then dispatch recheck
      if (a.listCalls === 3) a.models = [];
    };
    const created = await supertest(app)
      .post('/api/generations')
      .send({ conversationId: PAIR_CONVERSATION, providerId: 'a', model: 'shared', content: 'hi' })
      .expect(202);
    const event = await terminal(manager, created.body.generationId);
    expect(event.data).toMatchObject({
      state: GenerationState.FAILED,
      error: { code: ErrorCode.MODEL_NOT_FOUND },
      providerId: 'a',
    });
    expect(a.requests).toHaveLength(0);
    const snapshot = await supertest(app)
      .get(`/api/generations/${created.body.generationId}`)
      .expect(200);
    expect(snapshot.body).toMatchObject({
      state: GenerationState.FAILED,
      error: { code: ErrorCode.MODEL_NOT_FOUND },
    });
  });
});
