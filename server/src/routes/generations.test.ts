import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import type { PublicUser } from '@shared/auth';
import { ErrorCode } from '@shared/errors';
import { GenerationState, type ModelInfo } from '@shared/generation';

import { createApp } from '../app';
import { GenerationManager } from '../generations/generation-manager';
import { SingleUserLegacyGenerationService } from '../generations/generation-service';
import { createNullLogger } from '../logger';
import { LlamaCppProvider } from '../providers/llama-cpp';
import type { Provider, ProviderChatRequest, ProviderStreamCallbacks } from '../providers/types';
import { createTestAuthMiddleware } from '../testing/auth';
import {
  chatChunk,
  startMockProvider,
  writeProviderData,
  type MockStreamHandler,
  type MockProviderOptions,
  type RunningMockProvider,
} from '../testing/mock-provider';
import { openSse, type SseReader } from '../testing/sse-client';

const TEST_USER: PublicUser = {
  id: '00000000-0000-0000-0000-000000000000',
  username: 'legacy',
  role: 'user',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

/** Test-only JSON view; production DTOs remain strictly defined in shared/. */
interface TestJson {
  generationId: string;
  assistantMessageId: string;
  state: GenerationState;
  content: string;
  reasoning: string;
  delta: string;
  error: { code: string; message: string };
  [key: string]: unknown;
}

type EventRecord = Extract<Awaited<ReturnType<SseReader['nextEvent']>>, { kind: 'event' }>;

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

class CountingProvider implements Provider {
  readonly cancelCalls: string[] = [];
  constructor(private readonly delegate: Provider) {}

  listModels(): Promise<ModelInfo[]> {
    return this.delegate.listModels();
  }

  streamChat(request: ProviderChatRequest, callbacks: ProviderStreamCallbacks): Promise<void> {
    return this.delegate.streamChat(request, callbacks);
  }

  async cancel(requestId: string): Promise<void> {
    this.cancelCalls.push(requestId);
    await this.delegate.cancel(requestId);
  }
}

interface Context {
  baseUrl: string;
  manager: GenerationManager;
  provider: CountingProvider;
  mock: RunningMockProvider;
  close(): Promise<void>;
}

let context: Context | undefined;

afterEach(async () => {
  await context?.close();
  context = undefined;
});

async function startContext(
  onStream?: MockStreamHandler,
  options: {
    apiKey?: string;
    timeoutMs?: number;
    providerTimeoutMs?: number;
    retentionMs?: number;
    cap?: number;
    heartbeatMs?: number;
    onModels?: MockProviderOptions['onModels'];
  } = {},
): Promise<Context> {
  const apiKey = options.apiKey ?? 'route-secret';
  const mock = await startMockProvider({ apiKey, onStream, onModels: options.onModels });
  const delegate = new LlamaCppProvider({
    baseUrl: mock.baseUrl,
    apiKey,
    timeoutMs: options.providerTimeoutMs ?? 1_000,
    maxOutputTokens: 64,
  });
  const provider = new CountingProvider(delegate);
  const manager = new GenerationManager({
    provider,
    timeoutMs: options.timeoutMs ?? 1_000,
    retentionMs: options.retentionMs ?? 60_000,
    cap: options.cap ?? 100,
    maxOutputTokens: 64,
  });
  const app = createApp(createNullLogger(), {
    generationManager: new SingleUserLegacyGenerationService(manager, TEST_USER.id),
    auth: createTestAuthMiddleware(TEST_USER),
    heartbeatMs: options.heartbeatMs ?? 15_000,
  });
  const server: Server = createServer(app);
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
    manager,
    provider,
    mock,
    async close() {
      manager.close();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of [...sockets]) socket.destroy();
      await closed;
      await mock.close();
    },
  };
  context = result;
  return result;
}

async function postGeneration(
  baseUrl: string,
  body: unknown = { model: 'mock-model', messages: [{ role: 'user', content: 'hello' }] },
): Promise<{ response: Response; body: TestJson }> {
  const response = await fetch(`${baseUrl}/api/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  return { response, body: (await response.json()) as TestJson };
}

async function snapshot(
  baseUrl: string,
  id: string,
): Promise<{ response: Response; body: TestJson }> {
  const response = await fetch(`${baseUrl}/api/generations/${encodeURIComponent(id)}`);
  return { response, body: (await response.json()) as TestJson };
}

/**
 * Reads through EOF so duplicate-terminal counting covers the whole stream,
 * not just the prefix up to the first terminal event. Only valid once the
 * server has ended the response (it ends after the terminal event). The
 * overall watchdog bound means a heartbeat-only stream that never ends
 * fails the test instead of looping indefinitely.
 */
async function readToEof(reader: SseReader, overallMs = 10_000): Promise<EventRecord[]> {
  const events: EventRecord[] = [];
  const deadline = Date.now() + overallMs;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error('readToEof watchdog: stream did not reach EOF within the overall deadline');
    }
    const event = await reader.nextEvent(Math.min(5_000, remaining));
    if (event === null) return events;
    events.push(event);
  }
}

function data(event: { data: string }): TestJson {
  return JSON.parse(event.data) as TestJson;
}

function controlledStream(
  gate: Deferred,
  first = 'Hello',
  initialGate?: Deferred,
): MockStreamHandler {
  return async (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    // When an initial gate is supplied, hold the first chunks until the test
    // has observed the initial SSE snapshot, so event-order assertions never
    // depend on whether the provider won the race against observer attach.
    await initialGate?.promise;
    writeProviderData(response, chatChunk({ reasoning_content: 'reason ' }));
    writeProviderData(response, chatChunk({ content: first }));
    await gate.promise;
    writeProviderData(response, chatChunk({ content: ' world' }));
    writeProviderData(response, chatChunk({}, 'stop'));
    writeProviderData(response, '[DONE]');
    response.end();
  };
}

describe('generation HTTP/SSE routes', () => {
  it('discovers models through an explicit safe DTO', async () => {
    const ctx = await startContext();
    const response = await fetch(`${ctx.baseUrl}/api/models`);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      models: [
        { id: 'mock-model', contextLength: 8192 },
        { id: 'mock-other', contextLength: 8192 },
      ],
    });
    expect(JSON.stringify(body)).not.toContain('mock-upstream-owner');
    expect(JSON.stringify(body)).not.toContain('route-secret');
  });

  it('INV-04: streams content/reasoning with SSE headers, ids, and a terminal snapshot', async () => {
    const gate = deferred();
    const initialGate = deferred();
    const ctx = await startContext(controlledStream(gate, 'Hello', initialGate));
    const created = await postGeneration(ctx.baseUrl);
    expect(created.response.status).toBe(202);
    expect(Object.keys(created.body).sort()).toEqual(['assistantMessageId', 'generationId']);

    const reader = await openSse(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/stream`,
    );
    expect(reader.response.headers.get('content-type')).toContain('text/event-stream');
    expect(reader.response.headers.get('cache-control')).toBe('no-cache');
    expect(reader.response.headers.get('x-accel-buffering')).toBe('no');
    expect(reader.response.headers.get('content-encoding')).toBeNull();

    const firstSnapshot = await reader.nextEvent();
    expect(firstSnapshot?.event).toBe('snapshot');
    // The initial gate proves the snapshot preceded any provider chunk.
    expect(data(firstSnapshot!).content).toBe('');
    initialGate.resolve();
    const reasoning = await reader.nextEvent();
    const content = await reader.nextEvent();
    expect(reasoning?.event).toBe('reasoning');
    expect(content?.event).toBe('content');
    gate.resolve();
    const rest = await readToEof(reader);
    const events = [firstSnapshot, reasoning, content, ...rest].filter((event) => event !== null);
    const ids = events.map((event) => Number(event.id));
    expect(ids.every((id, index) => index === 0 || id > ids[index - 1]!)).toBe(true);
    expect(events.filter((event) => event.event === 'terminal')).toHaveLength(1);
    expect(
      events
        .filter((event) => event.event === 'content')
        .map((event) => data(event).delta)
        .join(''),
    ).toBe('Hello world');
    expect(
      events
        .filter((event) => event.event === 'reasoning')
        .map((event) => data(event).delta)
        .join(''),
    ).toBe('reason ');

    const final = await snapshot(ctx.baseUrl, created.body.generationId);
    expect(final.body).toMatchObject({
      state: GenerationState.COMPLETED,
      terminalStatus: GenerationState.COMPLETED,
      content: 'Hello world',
      reasoning: 'reason ',
    });
    expect(JSON.stringify(final.body)).not.toContain('route-secret');
    await reader.cancel();
  });

  it('validates request bodies and rejects unknown models before chat', async () => {
    const ctx = await startContext();
    const missing = await postGeneration(ctx.baseUrl, {
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(missing.response.status).toBe(400);
    expect(missing.body.error.code).toBe(ErrorCode.VALIDATION);

    const emptyMessages = await postGeneration(ctx.baseUrl, { model: 'mock-model', messages: [] });
    expect(emptyMessages.response.status).toBe(400);
    expect(emptyMessages.body.error.code).toBe(ErrorCode.VALIDATION);

    const unknownField = await postGeneration(ctx.baseUrl, {
      model: 'mock-model',
      messages: [{ role: 'user', content: 'hello', extra: true }],
    });
    expect(unknownField.response.status).toBe(400);
    expect(unknownField.body.error.code).toBe(ErrorCode.VALIDATION);

    const unknown = await postGeneration(ctx.baseUrl, {
      model: 'not-discovered',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(unknown.response.status).toBe(400);
    expect(unknown.body.error.code).toBe(ErrorCode.MODEL_NOT_FOUND);
    expect(
      ctx.mock.requests.filter((request) => request.url === '/v1/chat/completions'),
    ).toHaveLength(0);
  });

  it('INV-02: rejects top-level unknown fields and unparsed text/plain bodies', async () => {
    const ctx = await startContext();

    const topLevelExtra = await postGeneration(ctx.baseUrl, {
      model: 'mock-model',
      messages: [{ role: 'user', content: 'hello' }],
      extra: 'top-level',
    });
    expect(topLevelExtra.response.status).toBe(400);
    expect(topLevelExtra.body.error.code).toBe(ErrorCode.VALIDATION);

    const textPlain = await fetch(`${ctx.baseUrl}/api/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Accept: 'application/json' },
      body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(textPlain.status).toBe(400);
    expect(((await textPlain.json()) as TestJson).error.code).toBe(ErrorCode.VALIDATION);
    expect(ctx.manager.size).toBe(0);
  });

  it('INV-02: cancel rejects garbage/unknown bodies but preserves a legitimately empty request', async () => {
    const gate = deferred();
    const ctx = await startContext(controlledStream(gate));
    const created = await postGeneration(ctx.baseUrl);
    const id = created.body.generationId;

    // text/plain garbage must not cancel: express.json() skips it and the
    // unparsed-body guard rejects it before the optional cancel schema.
    const garbage = await fetch(`${ctx.baseUrl}/api/generations/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'garbage-that-must-not-cancel',
    });
    expect(garbage.status).toBe(400);
    expect(((await garbage.json()) as TestJson).error.code).toBe(ErrorCode.VALIDATION);
    expect(ctx.manager.getSnapshot(id).state).toBe(GenerationState.STREAMING);

    // Unknown fields in a JSON cancel body are rejected too.
    const unknownField = await fetch(
      `${ctx.baseUrl}/api/generations/${encodeURIComponent(id)}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"unexpected":true}',
      },
    );
    expect(unknownField.status).toBe(400);
    expect(ctx.manager.getSnapshot(id).state).toBe(GenerationState.STREAMING);

    // A legitimately empty cancel request (no body at all) still works.
    const empty = await fetch(`${ctx.baseUrl}/api/generations/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    });
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as TestJson).state).toBe(GenerationState.CANCELLED);
    gate.resolve();
  });

  it('normalizes model discovery failures without upstream details', async () => {
    const ctx = await startContext(undefined, {
      onModels: (_request, response) => {
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'sensitive-model-upstream-body' }));
      },
    });
    const response = await fetch(`${ctx.baseUrl}/api/models`);
    const body = (await response.json()) as TestJson;
    expect(response.status).toBe(502);
    expect(body.error.code).toBe(ErrorCode.PROVIDER_ERROR);
    expect(JSON.stringify(body)).not.toContain('sensitive-model-upstream-body');
    expect(JSON.stringify(body)).not.toContain('route-secret');
  });

  it('marks invalid provider responses failed and never returns raw upstream data', async () => {
    const ctx = await startContext((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end('data: {"choices":[{"delta":{"content":42}}]}\n\n');
    });
    const created = await postGeneration(ctx.baseUrl);
    const reader = await openSse(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/stream`,
    );
    const events = await readToEof(reader);
    const terminal = events.find((event) => event.event === 'terminal');
    expect(terminal).toBeDefined();
    expect(data(terminal!).state).toBe(GenerationState.FAILED);
    expect(JSON.stringify(events)).not.toContain('route-secret');
    expect(JSON.stringify(events)).not.toContain('"content":42');
    await reader.cancel();
  });

  it('marks upstream failure failed without leaking its body or credentials', async () => {
    const ctx = await startContext((_request, response) => {
      response.writeHead(500, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'sensitive-upstream-body' }));
    });
    const created = await postGeneration(ctx.baseUrl, {
      model: 'mock-model',
      messages: [{ role: 'user', content: 'private-user-prompt' }],
    });
    const reader = await openSse(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/stream`,
    );
    const events = await readToEof(reader);
    const final = await snapshot(ctx.baseUrl, created.body.generationId);
    const exposed = JSON.stringify({ events, final: final.body, created: created.body });
    expect(data(events.find((event) => event.event === 'terminal')!).state).toBe(
      GenerationState.FAILED,
    );
    expect(exposed).not.toContain('sensitive-upstream-body');
    expect(exposed).not.toContain('route-secret');
    expect(exposed).not.toContain('private-user-prompt');
    await reader.cancel();
  });

  it('times out a stalled generation and emits timed_out once', async () => {
    const ctx = await startContext(
      (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.write(`data: ${JSON.stringify(chatChunk({ content: 'partial' }))}\n\n`);
      },
      { timeoutMs: 30, providerTimeoutMs: 1_000 },
    );
    const created = await postGeneration(ctx.baseUrl);
    const reader = await openSse(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/stream`,
    );
    const events = await readToEof(reader);
    expect(events.filter((event) => event.event === 'terminal')).toHaveLength(1);
    expect(data(events.at(-1)!).state).toBe(GenerationState.TIMED_OUT);
    expect(ctx.provider.cancelCalls).toContain(created.body.generationId);
    await reader.cancel();
  });

  it('INV-05: cancel is terminal and late provider completion cannot change it', async () => {
    const gate = deferred();
    const initialGate = deferred();
    const ctx = await startContext(controlledStream(gate, 'partial', initialGate));
    const created = await postGeneration(ctx.baseUrl);
    const reader = await openSse(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/stream`,
    );
    const firstSnapshot = await reader.nextEvent();
    expect(firstSnapshot?.event).toBe('snapshot');
    expect(data(firstSnapshot!).content).toBe('');
    initialGate.resolve();
    await reader.nextEvent();
    await reader.nextEvent();
    const cancelResponse = await fetch(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/cancel`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    expect(cancelResponse.status).toBe(200);
    expect(((await cancelResponse.json()) as TestJson).state).toBe(GenerationState.CANCELLED);
    gate.resolve();
    const events = await readToEof(reader);
    expect(events.filter((event) => event.event === 'terminal')).toHaveLength(1);
    const final = await snapshot(ctx.baseUrl, created.body.generationId);
    expect(final.body.state).toBe(GenerationState.CANCELLED);
    expect(final.body.content).toBe('partial');
    expect(final.body.content).not.toContain('world');
    await reader.cancel();
  });

  it('INV-05: a real HTTP cancel/complete race emits exactly one terminal state', async () => {
    const gate = deferred();
    const ctx = await startContext(controlledStream(gate));
    const created = await postGeneration(ctx.baseUrl);
    const reader = await openSse(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/stream`,
    );

    const cancelRequest = fetch(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/cancel`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    gate.resolve();
    const cancelResponse = await cancelRequest;
    await cancelResponse.json();
    // Read through EOF before counting terminals so a late duplicate would
    // be observed rather than truncated away.
    const events = await readToEof(reader);
    const terminalEvents = events.filter((event) => event.event === 'terminal');
    expect(terminalEvents).toHaveLength(1);
    const final = await snapshot(ctx.baseUrl, created.body.generationId);
    expect([GenerationState.COMPLETED, GenerationState.CANCELLED]).toContain(final.body.state);
    expect(terminalEvents[0] && data(terminalEvents[0]).state).toBe(final.body.state);
    await reader.cancel();
  });

  it('reconnecting after the terminal state receives snapshot, one terminal, then EOF', async () => {
    const ctx = await startContext();
    const created = await postGeneration(ctx.baseUrl);
    const first = await openSse(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/stream`,
    );
    const firstEvents = await readToEof(first);
    expect(firstEvents.filter((event) => event.event === 'terminal')).toHaveLength(1);
    await first.cancel();

    // Wait-for-terminal-then-reconnect: the record is terminal, so the new
    // observer gets the current snapshot, exactly one terminal event, and
    // then the server closes the stream.
    const reconnected = await openSse(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/stream`,
    );
    const events = await readToEof(reconnected);
    expect(events[0]?.event).toBe('snapshot');
    expect(events.filter((event) => event.event === 'terminal')).toHaveLength(1);
    expect(data(events.at(-1)!).state).toBe(GenerationState.COMPLETED);
    expect(ctx.provider.cancelCalls).toEqual([]);
    await reconnected.cancel();
  });

  it('INV-06: SSE disconnect does not cancel; reconnect receives snapshot then live events', async () => {
    const gate = deferred();
    const initialGate = deferred();
    const ctx = await startContext(controlledStream(gate, 'Hello', initialGate), {
      heartbeatMs: 20,
    });
    const created = await postGeneration(ctx.baseUrl);
    const first = await openSse(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/stream`,
    );
    expect((await first.nextEvent())?.event).toBe('snapshot');
    initialGate.resolve();
    expect((await first.nextEvent())?.event).toBe('reasoning');
    expect((await first.nextEvent())?.event).toBe('content');
    const heartbeat = await first.next();
    expect(heartbeat).toMatchObject({ kind: 'comment', text: 'ping' });
    await first.cancel();

    gate.resolve();
    const reconnected = await openSse(
      `${ctx.baseUrl}/api/generations/${created.body.generationId}/stream`,
    );
    const events = await readToEof(reconnected);
    const initial = events[0];
    expect(initial?.event).toBe('snapshot');
    expect(data(initial!).content).toContain('Hello');
    expect(data(events.at(-1)!).state).toBe(GenerationState.COMPLETED);
    expect(ctx.provider.cancelCalls).toEqual([]);
    const final = await snapshot(ctx.baseUrl, created.body.generationId);
    expect(final.body.content).toBe('Hello world');
    await reconnected.cancel();
  });

  it('returns GENERATION_NOT_FOUND for unknown ids', async () => {
    const ctx = await startContext();
    const response = await fetch(
      `${ctx.baseUrl}/api/generations/00000000-0000-0000-0000-000000000000`,
    );
    expect(response.status).toBe(404);
    expect(((await response.json()) as TestJson).error.code).toBe(ErrorCode.GENERATION_NOT_FOUND);
  });

  it('uses canonical PROVIDER_UNAVAILABLE when no provider is configured', async () => {
    const manager = new GenerationManager({ provider: null });
    const app = createApp(createNullLogger(), {
      generationManager: new SingleUserLegacyGenerationService(manager, TEST_USER.id),
      auth: createTestAuthMiddleware(TEST_USER),
    });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const response = await fetch(`${base}/api/models`);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: {
          code: ErrorCode.PROVIDER_UNAVAILABLE,
          message: 'The model provider is unavailable',
        },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
