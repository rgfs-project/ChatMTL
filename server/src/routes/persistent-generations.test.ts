import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import supertest from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import type { PublicUser } from '@shared/auth';
import { ErrorCode } from '@shared/errors';
import { GenerationState, type ModelInfo } from '@shared/generation';

import { createApp } from '../app';
import { ConversationIndex } from '../conversations/conversation-index';
import { SingleUserPersistentGenerationService } from '../generations/generation-service';
import { PersistentGenerationManager } from '../generations/persistent-generation-manager';
import { createNullLogger } from '../logger';
import type { Provider, ProviderChatRequest, ProviderStreamCallbacks } from '../providers/types';
import { ConversationStorage } from '../storage/conversation-storage';
import { createTestAuthMiddleware } from '../testing/auth';

const USER = '00000000-0000-0000-0000-000000000000';
const TEST_USER: PublicUser = {
  id: USER,
  username: 'persistent',
  role: 'user',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const directories: string[] = [];
const managers: PersistentGenerationManager[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.closeAsync()));
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

class RouteProvider implements Provider {
  models: ModelInfo[] = [{ id: 'model' }];
  readonly requests: ProviderChatRequest[] = [];
  onStream:
    ((request: ProviderChatRequest, callbacks: ProviderStreamCallbacks) => Promise<void>) | null =
    null;

  async listModels(): Promise<ModelInfo[]> {
    return this.models;
  }
  async streamChat(
    request: ProviderChatRequest,
    callbacks: ProviderStreamCallbacks,
  ): Promise<void> {
    this.requests.push(request);
    if (this.onStream) return this.onStream(request, callbacks);
    callbacks.onContent('ok');
  }
  async cancel(): Promise<void> {}
}

async function fixture(options: { cap?: number; defaultContextTokens?: number } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase3-route-'));
  directories.push(directory);
  const storage = new ConversationStorage({
    dataDir: directory,
    localUserId: USER,
    logger: createNullLogger(),
  });
  const index = new ConversationIndex(storage, { logger: createNullLogger() });
  storage.setIndexInvalidator((id, change) => index.invalidate(id, change));
  const provider = new RouteProvider();
  const manager = new PersistentGenerationManager({
    provider,
    storage,
    logger: createNullLogger(),
    cap: options.cap ?? 10,
    defaultContextTokens: options.defaultContextTokens ?? 4096,
    maxOutputTokens: 16,
    housekeepingEnabled: false,
  });
  managers.push(manager);
  const app = createApp(createNullLogger(), {
    generationManager: new SingleUserPersistentGenerationService(manager, USER),
    auth: createTestAuthMiddleware(TEST_USER),
    conversationStorage: storage,
    conversationIndex: index,
  });
  await index.initialize();
  const created = await supertest(app).post('/api/conversations').send({}).expect(201);
  return { app, storage, manager, provider, conversationId: created.body.id as string };
}

describe('persistent generation HTTP API', () => {
  it('INV-08: accepts only the Phase 3 shape and returns all acceptance ids', async () => {
    const { app, conversationId, storage, manager } = await fixture();
    const response = await supertest(app)
      .post('/api/generations')
      .send({ conversationId, model: 'model', content: 'hello' })
      .expect(202);
    expect(Object.keys(response.body).sort()).toEqual([
      'assistantMessageId',
      'generationId',
      'userMessageId',
    ]);
    expect((await storage.read(conversationId)).conversation.messages[0]?.id).toBe(
      response.body.userMessageId,
    );
    expect(manager.getSnapshot(response.body.generationId).state).toBeDefined();
  });

  it('INV-02: rejects legacy/unknown fields with persistence none and no append', async () => {
    const { app, conversationId, storage, manager } = await fixture();
    for (const body of [
      { model: 'model', messages: [{ role: 'user', content: 'hello' }] },
      { conversationId, model: 'model', content: 'hello', extra: true },
      { conversationId, model: 'model', content: 'hello', createdAt: 'x' },
    ]) {
      const response = await supertest(app).post('/api/generations').send(body).expect(400);
      expect(response.body.error.code).toBe(ErrorCode.VALIDATION);
      expect(response.body.error.details.persistence).toBe('none');
    }
    expect((await storage.read(conversationId)).conversation.messages).toHaveLength(0);
    expect(manager.capacityCount).toBe(0);
  });

  it('INV-02/INV-08: body-parser rejections are definite pre-append failures', async () => {
    const { app, conversationId, storage, manager } = await fixture();
    const malformed = await supertest(app)
      .post('/api/generations')
      .set('Content-Type', 'application/json')
      .send('{"conversationId":')
      .expect(400);
    expect(malformed.body.error.code).toBe(ErrorCode.VALIDATION);
    expect(malformed.body.error.details).toEqual({ persistence: 'none' });

    const oversized = await supertest(app)
      .post('/api/generations')
      .send({ conversationId, model: 'model', content: 'x'.repeat(200_000) })
      .expect(413);
    expect(oversized.body.error.code).toBe(ErrorCode.PAYLOAD_TOO_LARGE);
    expect(oversized.body.error.details).toEqual({ persistence: 'none' });
    expect((await storage.read(conversationId)).conversation.messages).toHaveLength(0);
    expect(manager.capacityCount).toBe(0);
    expect(manager.reservationCount).toBe(0);
  });

  it('INV-08: post-append budget errors carry the exact user id and no generation', async () => {
    const { app, conversationId, storage, manager } = await fixture({ defaultContextTokens: 1 });
    const response = await supertest(app)
      .post('/api/generations')
      .send({ conversationId, model: 'model', content: 'x'.repeat(1000) })
      .expect(422);
    expect(response.body.error.code).toBe(ErrorCode.CONTEXT_TOO_LARGE);
    expect(response.body.error.details.persistence).toBe('user-appended');
    expect(response.body.error.details.userMessageId).toEqual(expect.any(String));
    expect(manager.size).toBe(0);
    expect((await storage.read(conversationId)).conversation.messages).toHaveLength(1);
  });

  it('INV-05: cancel waits for the canonical terminal disposition', async () => {
    const { app, conversationId, manager } = await fixture();
    const created = await supertest(app)
      .post('/api/generations')
      .send({ conversationId, model: 'model', content: 'hello' })
      .expect(202);
    const cancelled = await supertest(app)
      .post(`/api/generations/${created.body.generationId}/cancel`)
      .send({})
      .expect(200);
    expect(cancelled.body.state).toBe(GenerationState.CANCELLED);
    expect(manager.getSnapshot(created.body.generationId).terminalStatus).toBe(
      GenerationState.CANCELLED,
    );
  });
});
