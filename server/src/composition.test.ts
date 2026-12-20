import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { GenerationState } from '@shared/generation';

import { createCompositionRoot, type CompositionRoot } from './composition';
import { loadConfig } from './config';
import { createNullLogger } from './logger';
import { startMockProvider, type RunningMockProvider } from './testing/mock-provider';

interface Context {
  baseUrl: string;
  root: CompositionRoot;
  mock: RunningMockProvider;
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

async function startConfiguredRoot(): Promise<Context> {
  const mock = await startMockProvider({ apiKey: 'composition-secret' });
  // The same loadConfig -> createCompositionRoot path the production entry
  // point uses; no hand-reconstructed wiring.
  const config = loadConfig({
    LLAMA_BASE_URL: mock.baseUrl,
    LLAMA_API_KEY: 'composition-secret',
    PROVIDER_TIMEOUT_MS: '1000',
    GENERATION_TTL_MS: '60000',
    GENERATION_CAP: '10',
    SSE_HEARTBEAT_MS: '15000',
  });
  const root = createCompositionRoot(config, createNullLogger());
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
    async close() {
      root.manager.close();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of [...sockets]) socket.destroy();
      await closed;
      await mock.close();
    },
  };
  context = result;
  return result;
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

    const createdResponse = await fetch(`${ctx.baseUrl}/api/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(createdResponse.status).toBe(202);
    const created = (await createdResponse.json()) as { generationId: string };

    // observe() atomically captures the snapshot and registers the observer,
    // so this waits for the real terminal transition without polling/sleeps
    // even if the fast mock stream finishes before we subscribe.
    let resolveTerminal!: () => void;
    const terminal = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });
    const terminalEvents: string[] = [];
    const observation = ctx.root.manager.observe(created.generationId, {
      send(event) {
        if (event.event === 'terminal') {
          terminalEvents.push(event.event);
          resolveTerminal();
        }
      },
    });
    if (!observation.terminal) {
      await withDeadline(terminal, 5_000, 'generation terminal event');
    }

    const snapshotResponse = await fetch(
      `${ctx.baseUrl}/api/generations/${encodeURIComponent(created.generationId)}`,
    );
    const snapshot = (await snapshotResponse.json()) as { state: string; content: string };
    expect(snapshot.state).toBe(GenerationState.COMPLETED);
    expect(snapshot.content).toBe('Hello world');
    expect(terminalEvents.length).toBeLessThanOrEqual(1);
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
