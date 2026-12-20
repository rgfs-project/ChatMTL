import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  isConversationDetail,
  isConversationListResponse,
} from '../shared/src/conversation-guards';
import { isPersistentGenerationCreated, isGenerationSnapshot } from '../shared/src/generation';
import { createCompositionRoot, type CompositionRoot } from '../server/src/composition';
import { loadConfig, type AppConfig } from '../server/src/config';
import { createNullLogger } from '../server/src/logger';
import { startMockProvider, type RunningMockProvider } from '../server/src/testing/mock-provider';
import { openSse, type SseReader } from '../server/src/testing/sse-client';

interface RunningRoot {
  root: CompositionRoot;
  server: Server;
  baseUrl: string;
  sockets: Set<Socket>;
}

const running: RunningRoot[] = [];
const readers: SseReader[] = [];

async function startRoot(config: AppConfig): Promise<RunningRoot> {
  const root = createCompositionRoot(config, createNullLogger());
  await root.ready;
  const server = createServer(root.app);
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  const value = { root, server, sockets, baseUrl: `http://127.0.0.1:${address.port}` };
  running.push(value);
  return value;
}

async function stopRoot(value: RunningRoot): Promise<void> {
  const index = running.indexOf(value);
  if (index >= 0) running.splice(index, 1);
  if ('closeAsync' in value.root.manager) await value.root.manager.closeAsync();
  else value.root.manager.close();
  const closed = new Promise<void>((resolve) => value.server.close(() => resolve()));
  for (const socket of [...value.sockets]) socket.destroy();
  await closed;
}

async function request(baseUrl: string, route: string, init: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${route}`, init);
  const text = await response.text();
  return { response, body: text.length === 0 ? null : (JSON.parse(text) as unknown) };
}

async function createConversation(baseUrl: string): Promise<string> {
  const { response, body } = await request(baseUrl, '/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 201);
  assert.ok(isConversationDetail(body));
  return body.id;
}

async function generate(baseUrl: string, conversationId: string): Promise<void> {
  const { response, body } = await request(baseUrl, '/api/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId, model: 'mock-model', content: 'persist me' }),
  });
  assert.equal(response.status, 202);
  assert.ok(isPersistentGenerationCreated(body));
  const reader = await openSse(
    `${baseUrl}/api/generations/${encodeURIComponent(body.generationId)}/stream`,
  );
  readers.push(reader);
  const deadline = Date.now() + 10_000;
  for (;;) {
    assert.ok(Date.now() < deadline, 'generation did not reach terminal before the deadline');
    const event = await reader.nextEvent(5_000);
    assert.notEqual(event, null, 'generation stream ended before terminal');
    if (event?.event !== 'terminal') continue;
    const snapshot: unknown = JSON.parse(event.data);
    assert.ok(isGenerationSnapshot(snapshot));
    assert.equal(snapshot.state, 'completed');
    break;
  }
  await reader.cancel();
}

async function main(): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'chatds-verify-persistence-'));
  const mock: RunningMockProvider = await startMockProvider();
  try {
    const config = loadConfig({
      DATA_DIR: dataDir,
      LOCAL_USER_ID: '00000000-0000-0000-0000-000000000000',
      LLAMA_BASE_URL: mock.baseUrl,
      DEFAULT_CONTEXT_TOKENS: '4096',
      MAX_OUTPUT_TOKENS: '32',
      GENERATION_TTL_MS: '3600000',
      LOG_LEVEL: 'error',
    });
    let current = await startRoot(config);
    const firstId = await createConversation(current.baseUrl);
    const secondId = await createConversation(current.baseUrl);
    await generate(current.baseUrl, firstId);
    await stopRoot(current);

    // Restart with the same canonical DATA_DIR.
    current = await startRoot(config);
    const persisted = await request(current.baseUrl, `/api/conversations/${firstId}`);
    assert.equal(persisted.response.status, 200);
    assert.ok(isConversationDetail(persisted.body));
    assert.deepEqual(
      persisted.body.messages.map((message) => message.type),
      ['user', 'reasoning', 'assistant'],
    );
    assert.equal(persisted.body.messages.at(-1)?.body, 'Hello world');
    await stopRoot(current);

    // Deleting the derived index loses nothing and startup rebuilds it.
    const indexPath = path.join(
      dataDir,
      '00000000-0000-0000-0000-000000000000',
      'index',
      'chats.json',
    );
    await rm(indexPath);
    current = await startRoot(config);
    const rebuilt = await request(current.baseUrl, '/api/conversations');
    assert.equal(rebuilt.response.status, 200);
    assert.ok(isConversationListResponse(rebuilt.body));
    assert.ok(rebuilt.body.conversations.some((entry) => entry.id === firstId));
    await stopRoot(current);

    // A hand edit is reflected by a restart/rebuild, not by the old index.
    const markdownPath = path.join(
      dataDir,
      '00000000-0000-0000-0000-000000000000',
      'chats',
      `${firstId}.md`,
    );
    const markdown = await readFile(markdownPath, 'utf8');
    await writeFile(
      markdownPath,
      markdown.replace('title: "persist me"', 'title: "Hand edit"'),
      'utf8',
    );
    current = await startRoot(config);
    const edited = await request(current.baseUrl, '/api/conversations');
    assert.ok(isConversationListResponse(edited.body));
    assert.equal(
      edited.body.conversations.find((entry) => entry.id === firstId)?.title,
      'Hand edit',
    );

    // Corrupt only the second file; the first remains usable and malformed
    // content is never repaired or rewritten.
    const secondPath = path.join(
      dataDir,
      '00000000-0000-0000-0000-000000000000',
      'chats',
      `${secondId}.md`,
    );
    await writeFile(
      secondPath,
      `${await readFile(secondPath, 'utf8')}<!-- cc:user id=bad -->\n`,
      'utf8',
    );
    await stopRoot(current);
    current = await startRoot(config);
    const listed = await request(current.baseUrl, '/api/conversations');
    assert.ok(isConversationListResponse(listed.body));
    assert.equal(listed.body.conversations.find((entry) => entry.id === secondId)?.malformed, true);
    const malformed = await request(current.baseUrl, `/api/conversations/${secondId}`);
    assert.equal(malformed.response.status, 422);
    assert.deepEqual(malformed.body, {
      error: { code: 'CONVERSATION_MALFORMED', message: 'Conversation is malformed' },
    });
    const healthy = await request(current.baseUrl, `/api/conversations/${firstId}`);
    assert.equal(healthy.response.status, 200);
    const deleted = await request(current.baseUrl, `/api/conversations/${secondId}`, {
      method: 'DELETE',
    });
    assert.equal(deleted.response.status, 204);
    const afterDelete = await request(current.baseUrl, '/api/conversations');
    assert.ok(isConversationListResponse(afterDelete.body));
    assert.equal(
      afterDelete.body.conversations.some((entry) => entry.id === secondId),
      false,
    );
    await stopRoot(current);
    console.log(
      'verify:persistence: PASS — restart, rebuild, hand-edit, malformed isolation, delete',
    );
  } finally {
    for (const reader of readers.splice(0)) await reader.cancel();
    for (const value of [...running]) await stopRoot(value);
    await mock.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`verify:persistence: FAIL — ${message}\n`);
  process.exitCode = 1;
});
