import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import type { PublicUser } from '../shared/src/auth';
import {
  GenerationState,
  isGenerationCreated,
  isGenerationSnapshot,
  type GenerationSnapshot,
} from '../shared/src/generation';
import { createApp } from '../server/src/app';
import { GenerationManager } from '../server/src/generations/generation-manager';
import { SingleUserLegacyGenerationService } from '../server/src/generations/generation-service';
import { createNullLogger } from '../server/src/logger';
import { LlamaCppProvider } from '../server/src/providers/llama-cpp';
import { createTestAuthMiddleware } from '../server/src/testing/auth';
import {
  chatChunk,
  startMockProvider,
  writeProviderData,
  type MockStreamHandler,
} from '../server/src/testing/mock-provider';
import { openSse, type SseReader, type SseRecord } from '../server/src/testing/sse-client';

const TEST_USER: PublicUser = {
  id: '00000000-0000-0000-0000-000000000000',
  username: 'verify-legacy',
  role: 'user',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

type EventRecord = Extract<SseRecord, { kind: 'event' }>;

/**
 * Reads through EOF so duplicate-terminal counting covers the whole stream.
 * The server ends the SSE response after the terminal event, so EOF always
 * follows. The overall watchdog bound means a heartbeat-only stream that
 * never ends fails verification instead of looping indefinitely.
 */
async function readToEof(reader: SseReader, overallMs = 10_000): Promise<EventRecord[]> {
  const events: EventRecord[] = [];
  const deadline = Date.now() + overallMs;
  while (true) {
    const remaining = deadline - Date.now();
    assert.ok(remaining > 0, 'readToEof watchdog: stream did not reach EOF within the deadline');
    const event = await reader.nextEvent(Math.min(5_000, remaining));
    if (event === null) return events;
    events.push(event);
  }
}

function eventData(event: EventRecord): GenerationSnapshot {
  const value: unknown = JSON.parse(event.data);
  assert.ok(isGenerationSnapshot(value), 'terminal/snapshot event must be a safe snapshot DTO');
  return value;
}

async function postGeneration(baseUrl: string, content: string) {
  const response = await fetch(`${baseUrl}/api/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      model: 'mock-model',
      messages: [{ role: 'user', content }],
    }),
  });
  const body: unknown = await response.json();
  assert.equal(response.status, 202);
  assert.ok(isGenerationCreated(body));
  return body;
}

async function getSnapshot(baseUrl: string, id: string): Promise<GenerationSnapshot> {
  const response = await fetch(`${baseUrl}/api/generations/${encodeURIComponent(id)}`);
  const body: unknown = await response.json();
  assert.equal(response.status, 200);
  assert.ok(isGenerationSnapshot(body));
  return body;
}

async function main(): Promise<void> {
  const gate = deferred();
  // Deterministic gates: provider chunks are held until the corresponding
  // initial SSE snapshot has actually been observed by the reader, so event
  // order assertions never depend on timing.
  const initialSnapshotSeen = deferred();
  const cancelSnapshotSeen = deferred();
  const cancelGate = deferred();
  const onStream: MockStreamHandler = async (request, response) => {
    const body = request.body as { messages?: Array<{ content?: unknown }> };
    const prompt = body.messages?.[0]?.content;
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (prompt === 'cancel') {
      await cancelSnapshotSeen.promise;
      writeProviderData(response, chatChunk({ content: 'partial' }));
      await cancelGate.promise;
      writeProviderData(response, chatChunk({ content: ' late' }));
      writeProviderData(response, chatChunk({}, 'stop'));
      writeProviderData(response, '[DONE]');
      response.end();
      return;
    }
    await initialSnapshotSeen.promise;
    writeProviderData(response, chatChunk({ reasoning_content: 'verified reasoning ' }));
    writeProviderData(response, chatChunk({ content: 'Hello' }));
    await gate.promise;
    writeProviderData(response, chatChunk({ content: ' world' }));
    writeProviderData(response, chatChunk({}, 'stop'));
    writeProviderData(response, {
      choices: [],
      usage: { total_tokens: 3 },
      timings: { predicted_ms: 1 },
    });
    writeProviderData(response, '[DONE]');
    response.end();
  };

  const mock = await startMockProvider({
    apiKey: 'verify-provider-secret',
    onStream,
  });
  let manager: GenerationManager | undefined;
  let server: Server | undefined;
  const sockets = new Set<Socket>();
  const readers: SseReader[] = [];

  try {
    const provider = new LlamaCppProvider({
      baseUrl: mock.baseUrl,
      apiKey: 'verify-provider-secret',
      timeoutMs: 2_000,
      maxOutputTokens: 32,
    });
    manager = new GenerationManager({
      provider,
      timeoutMs: 2_000,
      retentionMs: 60_000,
      cap: 10,
      maxOutputTokens: 32,
    });
    const app = createApp(createNullLogger(), {
      generationManager: new SingleUserLegacyGenerationService(manager, TEST_USER.id),
      auth: createTestAuthMiddleware(TEST_USER),
      heartbeatMs: 25,
    });
    server = createServer(app);
    const listeningServer = server;
    listeningServer.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
      listeningServer.once('error', reject);
      listeningServer.listen(0, '127.0.0.1', () => resolve());
    });
    const address = listeningServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const modelsResponse = await fetch(`${baseUrl}/api/models`);
    const modelsBody = await modelsResponse.json();
    assert.equal(modelsResponse.status, 200);
    assert.equal(JSON.stringify(modelsBody).includes('verify-provider-secret'), false);
    assert.equal(JSON.stringify(modelsBody).includes('mock-upstream-owner'), false);

    const created = await postGeneration(baseUrl, 'verify hello');
    const first = await openSse(`${baseUrl}/api/generations/${created.generationId}/stream`);
    readers.push(first);
    assert.match(first.response.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(first.response.headers.get('cache-control'), 'no-cache');
    assert.equal(first.response.headers.get('x-accel-buffering'), 'no');
    assert.equal(first.response.headers.get('content-encoding'), null);
    const firstSnapshot = await first.nextEvent();
    assert.equal(firstSnapshot?.event, 'snapshot');
    assert.equal(eventData(firstSnapshot!).content, '');
    // Only now release the provider's initial chunks: the snapshot was
    // observed first, so the event order below is deterministic.
    initialSnapshotSeen.resolve();
    assert.equal((await first.nextEvent())?.event, 'reasoning');
    assert.equal((await first.nextEvent())?.event, 'content');
    assert.deepEqual(await first.next(), { kind: 'comment', text: 'ping' });
    await first.cancel();

    // Releasing the provider after disconnect must still finish the generation.
    gate.resolve();
    const reconnected = await openSse(`${baseUrl}/api/generations/${created.generationId}/stream`);
    readers.push(reconnected);
    const reconnectedEvents = await readToEof(reconnected);
    assert.equal(reconnectedEvents[0]?.event, 'snapshot');
    assert.equal(reconnectedEvents.filter((event) => event.event === 'terminal').length, 1);
    assert.equal(eventData(reconnectedEvents.at(-1)!).state, GenerationState.COMPLETED);
    const completed = await getSnapshot(baseUrl, created.generationId);
    assert.equal(completed.content, 'Hello world');
    assert.equal(completed.reasoning, 'verified reasoning ');
    assert.equal(completed.terminalStatus, GenerationState.COMPLETED);

    const cancelling = await postGeneration(baseUrl, 'cancel');
    const cancelStream = await openSse(
      `${baseUrl}/api/generations/${cancelling.generationId}/stream`,
    );
    readers.push(cancelStream);
    const cancelFirst = await cancelStream.nextEvent();
    assert.equal(cancelFirst?.event, 'snapshot');
    assert.ok(cancelFirst !== null && cancelFirst.kind === 'event');
    assert.equal(eventData(cancelFirst).content, '');
    // Release the provider's first chunk only after the snapshot was seen,
    // then wait for the partial content before cancelling.
    cancelSnapshotSeen.resolve();
    const partialEvent = await cancelStream.nextEvent();
    assert.equal(partialEvent?.event, 'content');
    assert.ok(partialEvent !== null && partialEvent.kind === 'event');
    assert.equal((JSON.parse(partialEvent.data) as { delta: string }).delta, 'partial');
    const cancelResponse = await fetch(
      `${baseUrl}/api/generations/${cancelling.generationId}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    const cancelBody: unknown = await cancelResponse.json();
    assert.equal(cancelResponse.status, 200);
    assert.ok(isGenerationSnapshot(cancelBody));
    assert.equal(cancelBody.state, GenerationState.CANCELLED);
    cancelGate.resolve();
    const cancelEvents = await readToEof(cancelStream);
    assert.equal(cancelEvents.filter((event) => event.event === 'terminal').length, 1);
    const cancelled = await getSnapshot(baseUrl, cancelling.generationId);
    assert.equal(cancelled.state, GenerationState.CANCELLED);
    assert.equal(cancelled.content, 'partial');

    const exposed = JSON.stringify({
      modelsBody,
      completed,
      cancelled,
      reconnectedEvents,
      cancelEvents,
    });
    assert.equal(exposed.includes('verify-provider-secret'), false);
    assert.equal(exposed.includes('verify hello'), false);
    console.log(
      'verify:generation: PASS — real HTTP/SSE generation, heartbeat, disconnect/reconnect, and cancel',
    );
    console.log(
      'verify:generation: cleanup scope — in-process servers/sockets only; no child processes started',
    );
  } finally {
    for (const reader of readers) await reader.cancel();
    manager?.close();
    if (server !== undefined) {
      const listeningServer = server;
      const closed = new Promise<void>((resolve) => listeningServer.close(() => resolve()));
      for (const socket of [...sockets]) socket.destroy();
      await closed;
    }
    await mock.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(`verify:generation: FAIL — ${message}`);
  process.exitCode = 1;
});
