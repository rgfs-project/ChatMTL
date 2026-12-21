import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { isSessionResponse, type PublicUser } from '@shared/auth';
import { GenerationState } from '@shared/generation';

import { createCompositionRoot, type CompositionRoot } from './composition';
import { loadConfig } from './config';
import { createNullLogger } from './logger';
import {
  chatChunk,
  startMockProvider,
  writeProviderData,
  type MockStreamHandler,
  type RunningMockProvider,
} from './testing/mock-provider';
import { openSse } from './testing/sse-client';

interface Context {
  baseUrl: string;
  root: CompositionRoot;
  mock: RunningMockProvider;
  dataDir: string;
  user: PublicUser;
  cookie: string;
  csrfToken: string;
  close(): Promise<void>;
}

let context: Context | undefined;

afterEach(async () => {
  await context?.close();
  context = undefined;
});

async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function waitForCondition(
  condition: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function login(baseUrl: string, username: string, password: string) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({ username, password }),
  });
  const body: unknown = await response.json();
  expect(response.status).toBe(200);
  expect(isSessionResponse(body) && body.state === 'authenticated').toBe(true);
  if (!isSessionResponse(body) || body.state !== 'authenticated') {
    throw new Error('Login did not return an authenticated session');
  }
  const setCookie = response.headers.get('set-cookie');
  expect(setCookie).toContain('HttpOnly');
  const cookie = setCookie?.split(';', 1)[0];
  if (cookie === undefined) throw new Error('Login returned no session cookie');
  return { user: body.user, csrfToken: body.csrfToken, cookie };
}

function headers(ctx: Context, stateChanging = false): Record<string, string> {
  return {
    Accept: 'application/json',
    Cookie: ctx.cookie,
    ...(stateChanging ? { 'Content-Type': 'application/json', 'X-CSRF-Token': ctx.csrfToken } : {}),
  };
}

async function startConfiguredRoot(
  options: { env?: Record<string, string>; onStream?: MockStreamHandler } = {},
): Promise<Context> {
  const mock = await startMockProvider({
    apiKey: 'composition-secret',
    onStream: options.onStream,
  });
  const dataDir = await mkdtemp(path.join(tmpdir(), 'chatds-phase4-composition-'));
  const config = loadConfig({
    DATA_DIR: dataDir,
    LLAMA_BASE_URL: mock.baseUrl,
    LLAMA_API_KEY: 'composition-secret',
    PROVIDER_TIMEOUT_MS: '1000',
    DEFAULT_CONTEXT_TOKENS: '1234',
    MAX_OUTPUT_TOKENS: '37',
    GENERATION_TTL_MS: '60000',
    GENERATION_CAP: '10',
    SSE_HEARTBEAT_MS: '15000',
    ...options.env,
  });
  const root = createCompositionRoot(config, createNullLogger());
  const server: Server = createServer(root.app);
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await root.close();
    const serverClosed = server.listening
      ? new Promise<void>((resolve) => server.close(() => resolve()))
      : null;
    for (const socket of [...sockets]) socket.destroy();
    await serverClosed;
    await mock.close();
    await rm(dataDir, { recursive: true, force: true });
  };

  try {
    await root.ready;
    const user = await root.users.createUser({
      username: 'owner',
      password: 'verify-password',
      role: 'admin',
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const session = await login(baseUrl, user.username, 'verify-password');
    const result: Context = {
      baseUrl,
      root,
      mock,
      dataDir,
      ...session,
      close,
    };
    context = result;
    return result;
  } catch (error) {
    await close();
    throw error;
  }
}

async function postGeneration(ctx: Context, content = 'hello'): Promise<string> {
  const conversationResponse = await fetch(`${ctx.baseUrl}/api/conversations`, {
    method: 'POST',
    headers: headers(ctx, true),
    body: '{}',
  });
  expect(conversationResponse.status).toBe(201);
  const conversation = (await conversationResponse.json()) as { id: string };
  const response = await fetch(`${ctx.baseUrl}/api/generations`, {
    method: 'POST',
    headers: headers(ctx, true),
    body: JSON.stringify({
      conversationId: conversation.id,
      model: 'mock-model',
      content,
    }),
  });
  expect(response.status).toBe(202);
  const created = (await response.json()) as { generationId: string };
  return created.generationId;
}

async function observeTerminal(ctx: Context, id: string): Promise<void> {
  let resolveTerminal!: () => void;
  const terminal = new Promise<void>((resolve) => {
    resolveTerminal = resolve;
  });
  const observation = await ctx.root.manager.observe(ctx.user.id, id, {
    send(event) {
      if (event.event === 'terminal') resolveTerminal();
    },
  });
  if (!observation.terminal) await withDeadline(terminal, 5_000, 'generation terminal event');
}

describe('composition root', () => {
  it('boots production wiring and serves authenticated models and generations', async () => {
    const ctx = await startConfiguredRoot();
    expect(ctx.root.provider).not.toBeNull();
    const modelsResponse = await fetch(`${ctx.baseUrl}/api/models`, {
      headers: headers(ctx),
    });
    expect(modelsResponse.status).toBe(200);
    const modelsBody = await modelsResponse.json();
    expect(modelsBody).toEqual({
      providers: [
        {
          providerId: 'local',
          providerName: 'Local',
          status: 'ready',
          stale: false,
          // Live discovery context is UNVERIFIED, so the DTO omits it.
          models: [{ id: 'mock-model' }, { id: 'mock-other' }],
        },
      ],
    });
    expect(JSON.stringify(modelsBody)).not.toContain('composition-secret');

    const generationId = await postGeneration(ctx);
    await observeTerminal(ctx, generationId);
    const snapshotResponse = await fetch(
      `${ctx.baseUrl}/api/generations/${encodeURIComponent(generationId)}`,
      { headers: headers(ctx) },
    );
    const snapshot = (await snapshotResponse.json()) as { state: string; content: string };
    expect(snapshot.state).toBe(GenerationState.COMPLETED);
    expect(snapshot.content).toBe('Hello world');
  });

  it('maps DEFAULT_CONTEXT_TOKENS and MAX_OUTPUT_TOKENS into provider, manager, and upstream', async () => {
    const ctx = await startConfiguredRoot();
    expect(ctx.root.provider?.defaultContextTokens).toBe(1234);
    expect(ctx.root.provider?.maxOutputTokens).toBe(37);
    expect(ctx.root.manager.defaultContextTokens).toBe(1234);
    expect(ctx.root.manager.maxOutputTokens).toBe(37);
    const generationId = await postGeneration(ctx);
    await observeTerminal(ctx, generationId);
    const chatRequest = ctx.mock.requests.find((request) => request.url === '/v1/chat/completions');
    expect((chatRequest?.body as { max_tokens?: number } | undefined)?.max_tokens).toBe(37);
  });

  it('maps PROVIDER_TIMEOUT_MS to a real generation deadline', async () => {
    const ctx = await startConfiguredRoot({
      env: { PROVIDER_TIMEOUT_MS: '150' },
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'partial' }));
      },
    });
    const generationId = await postGeneration(ctx);
    await observeTerminal(ctx, generationId);
    expect((await ctx.root.manager.getSnapshot(ctx.user.id, generationId)).state).toBe(
      GenerationState.TIMED_OUT,
    );
  });

  it('maps GENERATION_TTL_MS to terminal record eviction', async () => {
    const ctx = await startConfiguredRoot({ env: { GENERATION_TTL_MS: '80' } });
    const generationId = await postGeneration(ctx);
    await observeTerminal(ctx, generationId);
    expect((await ctx.root.manager.getSnapshot(ctx.user.id, generationId)).state).toBe(
      GenerationState.COMPLETED,
    );
    await waitForCondition(
      async () =>
        (
          await fetch(`${ctx.baseUrl}/api/generations/${encodeURIComponent(generationId)}`, {
            headers: headers(ctx),
          })
        ).status === 404,
      5_000,
      'TTL eviction of the terminal record',
    );
  });

  it('maps GENERATION_CAP to a non-evicting 409 at capacity', async () => {
    const ctx = await startConfiguredRoot({
      env: { GENERATION_CAP: '1' },
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'held' }));
      },
    });
    const first = await postGeneration(ctx);
    const conversationResponse = await fetch(`${ctx.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: headers(ctx, true),
      body: '{}',
    });
    const conversation = (await conversationResponse.json()) as { id: string };
    const secondResponse = await fetch(`${ctx.baseUrl}/api/generations`, {
      method: 'POST',
      headers: headers(ctx, true),
      body: JSON.stringify({
        conversationId: conversation.id,
        model: 'mock-model',
        content: 'second',
      }),
    });
    expect(secondResponse.status).toBe(409);
    expect(((await secondResponse.json()) as { error: { code: string } }).error.code).toBe(
      'GENERATION_CAPACITY',
    );
    expect(ctx.root.manager.size).toBe(1);
    const firstResponse = await fetch(
      `${ctx.baseUrl}/api/generations/${encodeURIComponent(first)}`,
      { headers: headers(ctx) },
    );
    expect(firstResponse.status).toBe(200);
  });

  it('maps SSE_HEARTBEAT_MS to stream heartbeat comments', async () => {
    const ctx = await startConfiguredRoot({
      env: { SSE_HEARTBEAT_MS: '40' },
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'held' }));
      },
    });
    const generationId = await postGeneration(ctx);
    const reader = await openSse(
      `${ctx.baseUrl}/api/generations/${encodeURIComponent(generationId)}/stream`,
      { headers: { Cookie: ctx.cookie } },
    );
    try {
      expect((await reader.nextEvent())?.event).toBe('snapshot');
      const heartbeat = await withDeadline(
        (async () => {
          while (true) {
            const record = await reader.next();
            if (record === null) throw new Error('stream ended before any heartbeat');
            if (record.kind === 'comment') return record;
          }
        })(),
        5_000,
        'heartbeat comment',
      );
      expect(heartbeat).toMatchObject({ kind: 'comment', text: 'ping' });
    } finally {
      await reader.cancel();
    }
  });

  it('boots without a provider and reports PROVIDER_UNAVAILABLE after login', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'chatds-phase4-no-provider-'));
    const root = createCompositionRoot(loadConfig({ DATA_DIR: dataDir }), createNullLogger());
    const server = createServer(root.app);
    try {
      await root.ready;
      const user = await root.users.createUser({ username: 'owner', password: 'secret' });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const session = await login(baseUrl, user.username, 'secret');
      const response = await fetch(`${baseUrl}/api/models`, {
        headers: { Cookie: session.cookie },
      });
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: {
          code: 'PROVIDER_UNAVAILABLE',
          message: 'The model provider is unavailable',
        },
      });
    } finally {
      await root.close();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
