import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isRegisterResponse, isSessionResponse, type PublicUser } from '../shared/src/auth';
import {
  isConversationDetail,
  isConversationListResponse,
} from '../shared/src/conversation-guards';
import { isPersistentGenerationCreated, isGenerationSnapshot } from '../shared/src/generation';
import { createCompositionRoot, type CompositionRoot } from '../server/src/composition';
import { loadConfig } from '../server/src/config';
import { createNullLogger } from '../server/src/logger';
import { startMockProvider, type RunningMockProvider } from '../server/src/testing/mock-provider';
import { openSse, type SseReader } from '../server/src/testing/sse-client';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const ADMIN_PASSWORD = 'admin-stdin-password';
const SECOND_PASSWORD = 'second-stdin-password';

interface Client {
  cookie: string | null;
  csrfToken: string | null;
}

interface Result {
  response: Response;
  body: unknown;
}

function captureCookie(client: Client, response: Response): void {
  const setCookie = response.headers.get('set-cookie');
  if (setCookie === null) return;
  const pair = setCookie.split(';', 1)[0] ?? '';
  if (!pair.startsWith('chatds_session=')) return;
  client.cookie = pair === 'chatds_session=' ? null : pair;
}

async function request(
  client: Client,
  baseUrl: string,
  route: string,
  init: RequestInit = {},
): Promise<Result> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (client.cookie !== null) headers.set('Cookie', client.cookie);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && client.csrfToken !== null) {
    headers.set('X-CSRF-Token', client.csrfToken);
  }
  const response = await fetch(`${baseUrl}${route}`, { ...init, headers });
  captureCookie(client, response);
  const text = await response.text();
  return { response, body: text.length === 0 ? null : (JSON.parse(text) as unknown) };
}

async function login(client: Client, baseUrl: string, username: string, password: string) {
  const result = await request(client, baseUrl, '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(result.response.status, 200);
  assert.ok(isSessionResponse(result.body) && result.body.state === 'authenticated');
  client.csrfToken = result.body.csrfToken;
  assert.ok(client.cookie !== null);
  assert.equal(JSON.stringify(result.body).includes('passwordHash'), false);
  assert.equal(JSON.stringify(result.body).includes(password), false);
  return result.body;
}

async function readCompletedStream(
  client: Client,
  baseUrl: string,
  generationId: string,
): Promise<void> {
  assert.ok(client.cookie !== null);
  const reader: SseReader = await openSse(
    `${baseUrl}/api/generations/${encodeURIComponent(generationId)}/stream`,
    { headers: { Cookie: client.cookie } },
  );
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      assert.ok(Date.now() < deadline, 'generation did not complete before the deadline');
      const event = await reader.nextEvent(5_000);
      assert.notEqual(event, null, 'generation stream ended before terminal');
      if (event?.event !== 'terminal') continue;
      const snapshot: unknown = JSON.parse(event.data);
      assert.ok(isGenerationSnapshot(snapshot));
      assert.equal(snapshot.state, 'completed');
      return;
    }
  } finally {
    await reader.cancel();
  }
}

async function main(): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'chatds-verify-auth-'));
  let mock: RunningMockProvider | null = null;
  let root: CompositionRoot | null = null;
  let server: Server | null = null;
  const sockets = new Set<Socket>();
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (root !== null) await root.close();
    const activeServer = server;
    if (activeServer !== null) {
      const closed = activeServer.listening
        ? new Promise<void>((resolve) => activeServer.close(() => resolve()))
        : null;
      for (const socket of [...sockets]) socket.destroy();
      await closed;
      assert.equal(activeServer.listening, false);
    }
    if (mock !== null) await mock.close();
    await rm(dataDir, { recursive: true, force: true });
  };

  try {
    // 1. Real npm CLI, password only on stdin ---------------------------------
    const cli = spawnSync(
      npmCommand,
      ['run', 'user:create', '--', '--username', 'admin', '--admin'],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          DATA_DIR: dataDir,
          NODE_ENV: 'test',
          LOG_LEVEL: 'error',
        },
        input: `${ADMIN_PASSWORD}\n`,
        encoding: 'utf8',
        timeout: 30_000,
        shell: process.platform === 'win32',
      },
    );
    assert.equal(cli.error, undefined);
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    assert.equal(cli.stdout.includes(ADMIN_PASSWORD), false);
    assert.equal(cli.stderr.includes(ADMIN_PASSWORD), false);
    assert.equal(cli.stdout.includes('passwordHash'), false);

    // 2. Real composition root and admin login --------------------------------
    mock = await startMockProvider();
    root = createCompositionRoot(
      loadConfig({
        DATA_DIR: dataDir,
        NODE_ENV: 'test',
        REGISTRATION_MODE: 'open',
        LLAMA_BASE_URL: mock.baseUrl,
        DEFAULT_CONTEXT_TOKENS: '4096',
        MAX_OUTPUT_TOKENS: '32',
        GENERATION_TTL_MS: '3600000',
        LOG_LEVEL: 'error',
      }),
      createNullLogger(),
    );
    await root.ready;
    const admin = (await root.users.listPublicUsers()).find((user) => user.username === 'admin');
    assert.ok(admin !== undefined);
    assert.equal(admin.role, 'admin');
    const httpServer = createServer(root.app);
    server = httpServer;
    httpServer.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    const address = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const adminClient: Client = { cookie: null, csrfToken: null };
    const adminSession = await login(adminClient, baseUrl, 'admin', ADMIN_PASSWORD);
    assert.equal(adminSession.user.role, 'admin');

    // 3. Full authenticated conversation flow ---------------------------------
    const created = await request(adminClient, baseUrl, '/api/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(created.response.status, 201);
    assert.ok(isConversationDetail(created.body));
    const conversationId = created.body.id;
    const generation = await request(adminClient, baseUrl, '/api/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId, model: 'mock-model', content: 'verify auth' }),
    });
    assert.equal(generation.response.status, 202);
    assert.ok(isPersistentGenerationCreated(generation.body));
    const generationId = generation.body.generationId;
    await readCompletedStream(adminClient, baseUrl, generationId);
    const detail = await request(adminClient, baseUrl, `/api/conversations/${conversationId}`);
    assert.equal(detail.response.status, 200);
    assert.ok(isConversationDetail(detail.body));
    assert.deepEqual(
      detail.body.messages.map((message) => message.type),
      ['user', 'reasoning', 'assistant'],
    );

    // 4. Open registration and second-user isolation --------------------------
    const secondClient: Client = { cookie: null, csrfToken: null };
    const registered = await request(secondClient, baseUrl, '/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ username: 'second', password: SECOND_PASSWORD }),
    });
    assert.equal(registered.response.status, 201);
    assert.ok(isRegisterResponse(registered.body));
    const secondUser: PublicUser = registered.body.user;
    assert.equal(secondUser.role, 'user');
    const secondStatus = await request(secondClient, baseUrl, '/api/auth/session');
    assert.ok(isSessionResponse(secondStatus.body));
    assert.equal(secondStatus.body.state, 'unauthenticated');
    await login(secondClient, baseUrl, 'second', SECOND_PASSWORD);

    const crossRead = await request(secondClient, baseUrl, `/api/conversations/${conversationId}`);
    assert.equal(crossRead.response.status, 404);
    const crossWrite = await request(
      secondClient,
      baseUrl,
      `/api/conversations/${conversationId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'not allowed' }),
      },
    );
    assert.equal(crossWrite.response.status, 404);
    const crossDelete = await request(
      secondClient,
      baseUrl,
      `/api/conversations/${conversationId}`,
      {
        method: 'DELETE',
      },
    );
    assert.equal(crossDelete.response.status, 404);
    const crossSnapshot = await request(secondClient, baseUrl, `/api/generations/${generationId}`);
    assert.equal(crossSnapshot.response.status, 404);
    const crossStream = await request(
      secondClient,
      baseUrl,
      `/api/generations/${generationId}/stream`,
    );
    assert.equal(crossStream.response.status, 404);
    const crossCancel = await request(
      secondClient,
      baseUrl,
      `/api/generations/${generationId}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    assert.equal(crossCancel.response.status, 404);
    const crossPost = await request(secondClient, baseUrl, '/api/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId, model: 'mock-model', content: 'not allowed' }),
    });
    assert.equal(crossPost.response.status, 404);
    const secondList = await request(secondClient, baseUrl, '/api/conversations');
    assert.ok(isConversationListResponse(secondList.body));
    assert.deepEqual(secondList.body.conversations, []);
    assert.equal(
      (await request(adminClient, baseUrl, `/api/conversations/${conversationId}`)).response.status,
      200,
    );

    // 5. Logout and old-cookie replay ------------------------------------------
    const revokedCookie = secondClient.cookie;
    assert.ok(revokedCookie !== null);
    const logout = await request(secondClient, baseUrl, '/api/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(logout.response.status, 204);
    assert.equal(secondClient.cookie, null);
    const replayClient: Client = { cookie: revokedCookie, csrfToken: null };
    const replay = await request(replayClient, baseUrl, '/api/conversations');
    assert.equal(replay.response.status, 401);
    assert.equal((replay.body as { error: { code: string } }).error.code, 'UNAUTHENTICATED');

    // 6. Test-only disable helper and immediate revocation ---------------------
    await login(secondClient, baseUrl, 'second', SECOND_PASSWORD);
    await root.users.setStatus(secondUser.id, 'disabled');
    const disabled = await request(secondClient, baseUrl, '/api/conversations');
    assert.equal(disabled.response.status, 401);
    const disabledStatus = await request(secondClient, baseUrl, '/api/auth/session');
    assert.ok(isSessionResponse(disabledStatus.body));
    assert.equal(disabledStatus.body.state, 'unauthenticated');
    const disabledLogin = await request(secondClient, baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ username: 'second', password: SECOND_PASSWORD }),
    });
    assert.equal(disabledLogin.response.status, 401);
    assert.equal((await request(adminClient, baseUrl, '/api/conversations')).response.status, 200);

    console.log(
      'verify:auth: PASS — CLI admin, login, conversation/SSE, second-user isolation, logout, disabled-user revocation',
    );
    console.log(
      'verify:auth: cleanup scope — reaped CLI child, in-process server/sockets/mock, temporary DATA_DIR',
    );
  } finally {
    await cleanup();
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`verify:auth: FAIL — ${message}\n`);
  process.exitCode = 1;
});
