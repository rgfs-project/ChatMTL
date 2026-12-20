import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { isSessionResponse, type PublicUser } from '../shared/src/auth';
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
  user: PublicUser;
  cookie: string;
  csrfToken: string;
}

const running: RunningRoot[] = [];
const readers: SseReader[] = [];

async function startRoot(config: AppConfig): Promise<RunningRoot> {
  const root = createCompositionRoot(config, createNullLogger());
  const server = createServer(root.app);
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const cleanup = async () => {
    await root.close();
    const closed = server.listening
      ? new Promise<void>((resolve) => server.close(() => resolve()))
      : null;
    for (const socket of [...sockets]) socket.destroy();
    await closed;
  };
  try {
    await root.ready;
    const user =
      (await root.users.listPublicUsers()).find((entry) => entry.username === 'persistence') ??
      (await root.users.createUser({ username: 'persistence', password: 'verify-password' }));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ username: user.username, password: 'verify-password' }),
    });
    const session: unknown = await login.json();
    assert.equal(login.status, 200);
    assert.ok(isSessionResponse(session) && session.state === 'authenticated');
    const setCookie = login.headers.get('set-cookie');
    const cookie = setCookie?.split(';', 1)[0];
    assert.ok(cookie !== undefined);
    const value = {
      root,
      server,
      sockets,
      baseUrl,
      user: session.user,
      cookie,
      csrfToken: session.csrfToken,
    };
    running.push(value);
    return value;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function stopRoot(value: RunningRoot): Promise<void> {
  const index = running.indexOf(value);
  if (index >= 0) running.splice(index, 1);
  await value.root.close();
  const closed = new Promise<void>((resolve) => value.server.close(() => resolve()));
  for (const socket of [...value.sockets]) socket.destroy();
  await closed;
}

async function request(current: RunningRoot, route: string, init: RequestInit = {}) {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  headers.set('Cookie', current.cookie);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    headers.set('X-CSRF-Token', current.csrfToken);
  }
  const response = await fetch(`${current.baseUrl}${route}`, { ...init, headers });
  const text = await response.text();
  return { response, body: text.length === 0 ? null : (JSON.parse(text) as unknown) };
}

async function createConversation(current: RunningRoot): Promise<string> {
  const { response, body } = await request(current, '/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 201);
  assert.ok(isConversationDetail(body));
  return body.id;
}

async function generate(current: RunningRoot, conversationId: string): Promise<void> {
  const { response, body } = await request(current, '/api/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId, model: 'mock-model', content: 'persist me' }),
  });
  assert.equal(response.status, 202);
  assert.ok(isPersistentGenerationCreated(body));
  const reader = await openSse(
    `${current.baseUrl}/api/generations/${encodeURIComponent(body.generationId)}/stream`,
    { headers: { Cookie: current.cookie } },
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
      LLAMA_BASE_URL: mock.baseUrl,
      DEFAULT_CONTEXT_TOKENS: '4096',
      MAX_OUTPUT_TOKENS: '32',
      GENERATION_TTL_MS: '3600000',
      LOG_LEVEL: 'error',
    });
    let current = await startRoot(config);
    const userId = current.user.id;
    const firstId = await createConversation(current);
    const secondId = await createConversation(current);
    await generate(current, firstId);
    await stopRoot(current);

    // Restart with the same canonical DATA_DIR and a fresh authenticated session.
    current = await startRoot(config);
    const persisted = await request(current, `/api/conversations/${firstId}`);
    assert.equal(persisted.response.status, 200);
    assert.ok(isConversationDetail(persisted.body));
    assert.deepEqual(
      persisted.body.messages.map((message) => message.type),
      ['user', 'reasoning', 'assistant'],
    );
    assert.equal(persisted.body.messages.at(-1)?.body, 'Hello world');
    await stopRoot(current);

    // Deleting the derived index loses nothing and startup rebuilds it.
    const indexPath = path.join(dataDir, userId, 'index', 'chats.json');
    await rm(indexPath);
    current = await startRoot(config);
    const rebuilt = await request(current, '/api/conversations');
    assert.equal(rebuilt.response.status, 200);
    assert.ok(isConversationListResponse(rebuilt.body));
    assert.ok(rebuilt.body.conversations.some((entry) => entry.id === firstId));
    await stopRoot(current);

    // A hand edit is reflected by a restart/rebuild, not by the old index.
    const markdownPath = path.join(dataDir, userId, 'chats', `${firstId}.md`);
    const markdown = await readFile(markdownPath, 'utf8');
    await writeFile(
      markdownPath,
      markdown.replace('title: "persist me"', 'title: "Hand edit"'),
      'utf8',
    );
    current = await startRoot(config);
    const edited = await request(current, '/api/conversations');
    assert.ok(isConversationListResponse(edited.body));
    assert.equal(
      edited.body.conversations.find((entry) => entry.id === firstId)?.title,
      'Hand edit',
    );

    // Corrupt only the second file; the first remains usable and malformed
    // content is never repaired or rewritten.
    const secondPath = path.join(dataDir, userId, 'chats', `${secondId}.md`);
    await writeFile(
      secondPath,
      `${await readFile(secondPath, 'utf8')}<!-- cc:user id=bad -->\n`,
      'utf8',
    );
    await stopRoot(current);
    current = await startRoot(config);
    const listed = await request(current, '/api/conversations');
    assert.ok(isConversationListResponse(listed.body));
    assert.equal(listed.body.conversations.find((entry) => entry.id === secondId)?.malformed, true);
    const malformed = await request(current, `/api/conversations/${secondId}`);
    assert.equal(malformed.response.status, 422);
    assert.deepEqual(malformed.body, {
      error: { code: 'CONVERSATION_MALFORMED', message: 'Conversation is malformed' },
    });
    const healthy = await request(current, `/api/conversations/${firstId}`);
    assert.equal(healthy.response.status, 200);
    const deleted = await request(current, `/api/conversations/${secondId}`, {
      method: 'DELETE',
    });
    assert.equal(deleted.response.status, 204);
    const afterDelete = await request(current, '/api/conversations');
    assert.ok(isConversationListResponse(afterDelete.body));
    assert.equal(
      afterDelete.body.conversations.some((entry) => entry.id === secondId),
      false,
    );
    await stopRoot(current);
    console.log(
      'verify:persistence: PASS — authenticated restart, rebuild, hand-edit, malformed isolation, delete',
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
