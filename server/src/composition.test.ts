import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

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
  close(): Promise<void>;
}

let context: Context | undefined;

afterEach(async () => {
  await context?.close();
  context = undefined;
});

/** A test deadline, not a sleep: the awaited condition must actually occur. */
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

/** Waits for a condition to become true within an overall deadline. */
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

async function startConfiguredRoot(
  options: { env?: Record<string, string>; onStream?: MockStreamHandler } = {},
): Promise<Context> {
  const mock = await startMockProvider({
    apiKey: 'composition-secret',
    onStream: options.onStream,
  });
  const dataDir = await mkdtemp(path.join(tmpdir(), 'chatds-phase3-composition-'));
  // The same loadConfig -> createCompositionRoot path the production entry
  // point uses; no hand-reconstructed wiring. Distinct values per setting so
  // a swapped mapping cannot pass unnoticed.
  const config = loadConfig({
    DATA_DIR: dataDir,
    LOCAL_USER_ID: '00000000-0000-0000-0000-000000000000',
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
  await root.ready;
  const server: Server = createServer(root.app);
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
  const result: Context = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    root,
    mock,
    dataDir,
    async close() {
      if ('closeAsync' in root.manager) await root.manager.closeAsync();
      else root.manager.close();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of [...sockets]) socket.destroy();
      await closed;
      await mock.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
  context = result;
  return result;
}

async function postGeneration(baseUrl: string, content = 'hello'): Promise<string> {
  const conversationResponse = await fetch(`${baseUrl}/api/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: '{}',
  });
  expect(conversationResponse.status).toBe(201);
  const conversation = (await conversationResponse.json()) as { id: string };
  const response = await fetch(`${baseUrl}/api/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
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

/** Observes a generation through its real terminal transition, no polling. */
async function observeTerminal(manager: CompositionRoot['manager'], id: string) {
  let resolveTerminal!: () => void;
  const terminal = new Promise<void>((resolve) => {
    resolveTerminal = resolve;
  });
  const observation = manager.observe(id, {
    send(event) {
      if (event.event === 'terminal') resolveTerminal();
    },
  });
  if (!observation.terminal) {
    await withDeadline(terminal, 5_000, 'generation terminal event');
  }
}

describe('composition root', () => {
  it('boots the production wiring from config and serves models and generations', async () => {
    const ctx = await startConfiguredRoot();
    expect(ctx.root.provider).not.toBeNull();

    const modelsResponse = await fetch(`${ctx.baseUrl}/api/models`);
    expect(modelsResponse.status).toBe(200);
    const modelsBody = await modelsResponse.json();
    expect(modelsBody).toEqual({
      models: [
        { id: 'mock-model', contextLength: 8192 },
        { id: 'mock-other', contextLength: 8192 },
      ],
    });
    expect(JSON.stringify(modelsBody)).not.toContain('composition-secret');

    const generationId = await postGeneration(ctx.baseUrl);
    await observeTerminal(ctx.root.manager, generationId);

    const snapshotResponse = await fetch(
      `${ctx.baseUrl}/api/generations/${encodeURIComponent(generationId)}`,
    );
    const snapshot = (await snapshotResponse.json()) as { state: string; content: string };
    expect(snapshot.state).toBe(GenerationState.COMPLETED);
    expect(snapshot.content).toBe('Hello world');
  });

  it('maps DEFAULT_CONTEXT_TOKENS and MAX_OUTPUT_TOKENS into provider, manager, and upstream', async () => {
    const ctx = await startConfiguredRoot();
    // Public readonly fields make the config -> object mapping observable.
    expect(ctx.root.provider?.defaultContextTokens).toBe(1234);
    expect(ctx.root.provider?.maxOutputTokens).toBe(37);
    expect(ctx.root.manager.defaultContextTokens).toBe(1234);
    expect(ctx.root.manager.maxOutputTokens).toBe(37);

    const generationId = await postGeneration(ctx.baseUrl);
    await observeTerminal(ctx.root.manager, generationId);
    // The manager's maxOutputTokens is what reaches the upstream request.
    const chatRequest = ctx.mock.requests.find((request) => request.url === '/v1/chat/completions');
    expect((chatRequest?.body as { max_tokens?: number } | undefined)?.max_tokens).toBe(37);
  });

  it('maps PROVIDER_TIMEOUT_MS to a real generation deadline', async () => {
    const ctx = await startConfiguredRoot({
      env: { PROVIDER_TIMEOUT_MS: '150' },
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'partial' }));
        // Held open: the configured deadline must fire.
      },
    });
    const generationId = await postGeneration(ctx.baseUrl);
    await observeTerminal(ctx.root.manager, generationId);
    expect(ctx.root.manager.getSnapshot(generationId).state).toBe(GenerationState.TIMED_OUT);
  });

  it('maps GENERATION_TTL_MS to terminal record eviction', async () => {
    const ctx = await startConfiguredRoot({ env: { GENERATION_TTL_MS: '80' } });
    const generationId = await postGeneration(ctx.baseUrl);
    await observeTerminal(ctx.root.manager, generationId);
    expect(ctx.root.manager.getSnapshot(generationId).state).toBe(GenerationState.COMPLETED);

    await waitForCondition(
      async () =>
        (await fetch(`${ctx.baseUrl}/api/generations/${encodeURIComponent(generationId)}`))
          .status === 404,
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
        // The active request remains held while the second submission arrives.
      },
    });
    const first = await postGeneration(ctx.baseUrl);
    const conversationResponse = await fetch(`${ctx.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const conversation = (await conversationResponse.json()) as { id: string };
    const secondResponse = await fetch(`${ctx.baseUrl}/api/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
    );
    expect(firstResponse.status).toBe(200);
  });

  it('maps SSE_HEARTBEAT_MS to stream heartbeat comments', async () => {
    const ctx = await startConfiguredRoot({
      env: { SSE_HEARTBEAT_MS: '40' },
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'held' }));
        // Held open so heartbeats are the only further records.
      },
    });
    const generationId = await postGeneration(ctx.baseUrl);
    const reader = await openSse(
      `${ctx.baseUrl}/api/generations/${encodeURIComponent(generationId)}/stream`,
    );
    try {
      expect((await reader.nextEvent())?.event).toBe('snapshot');
      // Live events may arrive first; read until the heartbeat comment.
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

  it('boots without a provider and reports PROVIDER_UNAVAILABLE', async () => {
    const root = createCompositionRoot(loadConfig({}), createNullLogger());
    expect(root.provider).toBeNull();
    const server = createServer(root.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/models`);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: {
          code: 'PROVIDER_UNAVAILABLE',
          message: 'The model provider is unavailable',
        },
      });
    } finally {
      root.manager.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
