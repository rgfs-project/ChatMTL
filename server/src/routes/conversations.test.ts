import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import supertest from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import type { PublicUser } from '@shared/auth';
import { ErrorCode } from '@shared/errors';

import { createApp } from '../app';
import { ConversationIndex } from '../conversations/conversation-index';
import { createNullLogger } from '../logger';
import { ConversationStorage } from '../storage/conversation-storage';
import { createTestAuthMiddleware } from '../testing/auth';

const USER = '00000000-0000-0000-0000-000000000000';
const TEST_USER: PublicUser = {
  id: USER,
  username: 'conversations',
  role: 'user',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const OTHER_USER = '99999999-9999-9999-9999-999999999999';
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase3-api-'));
  directories.push(directory);
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  const storage = new ConversationStorage({
    dataDir: directory,
    localUserId: USER,
    logger: createNullLogger(),
    now: () => (now += 1000),
  });
  const index = new ConversationIndex(storage, { logger: createNullLogger() });
  storage.setIndexInvalidator((id, change) => index.invalidate(id, change));
  const app = createApp(createNullLogger(), {
    auth: createTestAuthMiddleware(TEST_USER),
    conversationStorage: storage,
    conversationIndex: index,
  });
  await index.initialize();
  return { directory, storage, index, app };
}

describe('conversation CRUD API (INV-02, INV-03, INV-14)', () => {
  it('INV-14: creates, lists, opens, renames, and deletes using only server-side session identity', async () => {
    const { app, storage, directory } = await fixture();
    const created = await supertest(app)
      .post('/api/conversations')
      .set('x-user-id', OTHER_USER)
      .send({})
      .expect(201);
    const id = created.body.id as string;
    expect(created.body).toMatchObject({
      id,
      title: 'New conversation',
      messages: [],
    });
    expect(created.body.createdAt).toBe(created.body.updatedAt);
    expect(await readFile(storage.paths.conversationPath(id), 'utf8')).toContain(
      'formatVersion: 1',
    );
    expect(() => storage.paths.userDirectory(OTHER_USER)).not.toThrow();
    expect(await supertest(app).get('/api/conversations').expect(200)).toMatchObject({
      body: { conversations: [{ id, malformed: false, messageCount: 0 }] },
    });
    const opened = await supertest(app).get(`/api/conversations/${id}`).expect(200);
    expect(opened.body.id).toBe(id);
    const renamed = await supertest(app)
      .patch(`/api/conversations/${id}`)
      .send({ title: 'Renamed' })
      .expect(200);
    expect(renamed.body.title).toBe('Renamed');
    expect(renamed.body.createdAt).toBe(created.body.createdAt);
    await supertest(app).delete(`/api/conversations/${id}`).expect(204);
    const rawIndex = JSON.parse(await readFile(storage.paths.indexPath(), 'utf8')) as Array<{
      id: string;
    }>;
    expect(rawIndex.some((entry) => entry.id === id)).toBe(false);
    await supertest(app).get(`/api/conversations/${id}`).expect(404);
    expect((await supertest(app).get('/api/conversations').expect(200)).body).toEqual({
      conversations: [],
    });
    expect(directory).toContain('chatds-phase3-api-');
  });

  it('INV-02: rejects unknown fields and client-owned timestamps without a write', async () => {
    const { app, storage } = await fixture();
    const created = await supertest(app).post('/api/conversations').send({}).expect(201);
    const id = created.body.id as string;
    const before = await readFile(storage.paths.conversationPath(id), 'utf8');
    for (const body of [
      { title: 'client title' },
      { createdAt: '2020-01-01T00:00:00.000Z' },
      { updatedAt: '2020-01-01T00:00:00.000Z' },
      { unknown: true },
    ]) {
      const response = await supertest(app).post('/api/conversations').send(body).expect(400);
      expect(response.body.error.code).toBe(ErrorCode.VALIDATION);
    }
    for (const body of [
      { title: 'ok', createdAt: '2020-01-01T00:00:00.000Z' },
      { title: 'ok', updatedAt: '2020-01-01T00:00:00.000Z' },
      { title: 'ok', extra: true },
    ]) {
      const response = await supertest(app)
        .patch(`/api/conversations/${id}`)
        .send(body)
        .expect(400);
      expect(response.body.error.code).toBe(ErrorCode.VALIDATION);
    }
    expect(await readFile(storage.paths.conversationPath(id), 'utf8')).toBe(before);
  });

  it('INV-12: invalid route ids never become paths and identity headers are ignored', async () => {
    const { app, storage } = await fixture();
    const response = await supertest(app)
      .get('/api/conversations/..%2F..%2Foutside')
      .set('x-local-user-id', OTHER_USER)
      .expect(404);
    expect(response.body.error.code).toBe(ErrorCode.NOT_FOUND);
    expect(storage.paths.localUserId).toBe(USER);
  });
});

describe('derived index and malformed isolation (INV-10, INV-11)', () => {
  it('INV-11: rebuilds after index deletion, restart, and Markdown hand edits', async () => {
    const { app, storage, index, directory } = await fixture();
    const created = await supertest(app).post('/api/conversations').send({}).expect(201);
    const id = created.body.id as string;
    const indexPath = storage.paths.indexPath();
    await rm(indexPath);
    const rebuilt = new ConversationIndex(storage);
    await rebuilt.initialize();
    expect(await rebuilt.list()).toMatchObject([{ id, malformed: false }]);
    // Establish the original index's clean cache before the external edit.
    await index.list();
    const canonicalPath = storage.paths.conversationPath(id);
    const edited = (await readFile(canonicalPath, 'utf8')).replace(
      'title: "New conversation"',
      'title: "Hand edited"',
    );
    await writeFile(canonicalPath, edited, 'utf8');
    expect((await index.list())[0]?.title).not.toBe('Hand edited');
    await index.rebuild();
    expect((await index.list())[0]?.title).toBe('Hand edited');
    const restarted = new ConversationIndex(storage);
    await restarted.initialize();
    expect((await restarted.list())[0]?.title).toBe('Hand edited');
    expect(directory).toBe(storage.paths.dataDir);
  });

  it('INV-11: deletion filters an on-disk index even when the writer cache is unloaded', async () => {
    const { storage } = await fixture();
    const first = await storage.createConversation();
    const second = await storage.createConversation();
    const populated = new ConversationIndex(storage);
    await populated.rebuild();
    const unloaded = new ConversationIndex(storage);
    storage.setIndexInvalidator((id, change) => unloaded.invalidate(id, change));

    await storage.deleteConversation(first.id);
    const raw = JSON.parse(await readFile(storage.paths.indexPath(), 'utf8')) as Array<{
      id: string;
    }>;
    expect(raw.map((entry) => entry.id)).toEqual([second.id]);
    expect(await unloaded.list()).toMatchObject([{ id: second.id, malformed: false }]);
  });

  it('INV-10: malformed conversations stay listed, fail reads/mutations, and delete cleanly', async () => {
    const { app, storage, index } = await fixture();
    const first = await supertest(app).post('/api/conversations').send({}).expect(201);
    const second = await supertest(app).post('/api/conversations').send({}).expect(201);
    const id = first.body.id as string;
    const other = second.body.id as string;
    await writeFile(
      storage.paths.conversationPath(id),
      `${await readFile(storage.paths.conversationPath(id), 'utf8')}<!-- cc:user id=bad -->\n`,
      'utf8',
    );
    await index.rebuild();
    const list = await supertest(app).get('/api/conversations').expect(200);
    expect(list.body.conversations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id, malformed: true }),
        expect.objectContaining({ id: other, malformed: false }),
      ]),
    );
    const malformedGet = await supertest(app).get(`/api/conversations/${id}`).expect(422);
    expect(malformedGet.body.error.code).toBe(ErrorCode.CONVERSATION_MALFORMED);
    const malformedPatch = await supertest(app)
      .patch(`/api/conversations/${id}`)
      .send({ title: 'no repair' })
      .expect(422);
    expect(malformedPatch.body.error.code).toBe(ErrorCode.CONVERSATION_MALFORMED);
    await supertest(app).get(`/api/conversations/${other}`).expect(200);
    await supertest(app).delete(`/api/conversations/${id}`).expect(204);
    const after = await supertest(app).get('/api/conversations').expect(200);
    expect(after.body.conversations).toEqual([
      expect.objectContaining({ id: other, malformed: false }),
    ]);
  });

  it('INV-10: filesystem failures map to safe INTERNAL rather than CONVERSATION_MALFORMED', async () => {
    const { app, storage, directory } = await fixture();
    const created = await supertest(app).post('/api/conversations').send({}).expect(201);
    const id = created.body.id as string;
    const canonical = storage.paths.conversationPath(id);
    await rm(canonical);
    await mkdir(canonical);

    const response = await supertest(app).get(`/api/conversations/${id}`).expect(500);
    expect(response.body).toEqual({
      error: { code: ErrorCode.INTERNAL, message: 'Internal server error' },
    });
    expect(JSON.stringify(response.body)).not.toContain(directory);
  });
});
