import { createServer, type Server } from 'node:http';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { isSessionResponse, type PublicUser } from '@shared/auth';
import { GenerationState } from '@shared/generation';

import { createCompositionRoot, type CompositionRoot } from '../composition';
import { loadConfig } from '../config';
import { createNullLogger } from '../logger';
import {
  chatChunk,
  startMockProvider,
  writeProviderData,
  type MockStreamHandler,
  type RunningMockProvider,
} from '../testing/mock-provider';
import { openSse, type SseReader } from '../testing/sse-client';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface Flow {
  root: CompositionRoot;
  mock: RunningMockProvider;
  server: Server;
  sockets: Set<Socket>;
  baseUrl: string;
  directory: string;
  user: PublicUser;
  cookie: string;
  csrfToken: string;
  close(): Promise<void>;
}

const flows: Flow[] = [];
const readers: SseReader[] = [];
const cleanupGates: Array<() => void> = [];

afterEach(async () => {
  for (const release of cleanupGates.splice(0)) release();
  for (const reader of readers.splice(0)) await reader.cancel();
  await Promise.all(flows.splice(0).map((flow) => flow.close()));
});

async function startFlow(onStream: MockStreamHandler): Promise<Flow> {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase4-disable-flow-'));
  const mock = await startMockProvider({ onStream });
  const root = createCompositionRoot(
    loadConfig({
      DATA_DIR: directory,
      NODE_ENV: 'test',
      LLAMA_BASE_URL: mock.baseUrl,
      GENERATION_TTL_MS: '3600000',
    }),
    createNullLogger(),
  );
  const server = createServer(root.app);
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
    const closedServer = server.listening
      ? new Promise<void>((resolve) => server.close(() => resolve()))
      : null;
    for (const socket of [...sockets]) socket.destroy();
    await closedServer;
    await mock.close();
    await rm(directory, { recursive: true, force: true });
  };
  try {
    await root.ready;
    const user = await root.users.createUser({ username: 'alice', password: 'secret' });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ username: 'alice', password: 'secret' }),
    });
    const session: unknown = await login.json();
    expect(login.status).toBe(200);
    if (!isSessionResponse(session) || session.state !== 'authenticated') {
      throw new Error('Expected authenticated login');
    }
    const cookie = login.headers.get('set-cookie')?.split(';', 1)[0];
    if (cookie === undefined) throw new Error('Missing login cookie');
    const flow: Flow = {
      root,
      mock,
      server,
      sockets,
      baseUrl,
      directory,
      user,
      cookie,
      csrfToken: session.csrfToken,
      close,
    };
    flows.push(flow);
    return flow;
  } catch (error) {
    await close();
    throw error;
  }
}

async function request(flow: Flow, route: string, init: RequestInit = {}) {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  headers.set('Cookie', flow.cookie);
  headers.set('Accept', 'application/json');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    headers.set('X-CSRF-Token', flow.csrfToken);
  }
  const response = await fetch(`${flow.baseUrl}${route}`, { ...init, headers });
  const text = await response.text();
  return { response, body: text.length === 0 ? null : (JSON.parse(text) as unknown) };
}

async function createGeneration(flow: Flow): Promise<{
  conversationId: string;
  generationId: string;
}> {
  const conversation = await request(flow, '/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  expect(conversation.response.status).toBe(201);
  const conversationId = (conversation.body as { id: string }).id;
  const generation = await request(flow, '/api/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId, model: 'mock-model', content: 'hold' }),
  });
  expect(generation.response.status).toBe(202);
  return {
    conversationId,
    generationId: (generation.body as { generationId: string }).generationId,
  };
}

async function openGenerationStream(flow: Flow, generationId: string): Promise<SseReader> {
  const reader = await openSse(
    `${flow.baseUrl}/api/generations/${encodeURIComponent(generationId)}/stream`,
    { headers: { Cookie: flow.cookie } },
  );
  readers.push(reader);
  expect((await reader.nextEvent())?.event).toBe('snapshot');
  return reader;
}

async function readToEof(reader: SseReader) {
  const events = [];
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const event = await reader.nextEvent(1_000);
    if (event === null) return events;
    events.push(event);
  }
  throw new Error('SSE stream did not close before the deadline');
}

async function expectNoDurableArtifacts(flow: Flow): Promise<void> {
  await expect(lstat(path.join(flow.directory, '_system', 'generations'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
}

describe('disabled-user HTTP/SSE arbitration', () => {
  it('INV-05/INV-17: disable-first sends one cancelled terminal, closes, then returns 401', async () => {
    const allowPartial = deferred();
    const releaseProvider = deferred();
    const providerFinished = deferred();
    cleanupGates.push(allowPartial.resolve, releaseProvider.resolve, providerFinished.resolve);
    const onStream: MockStreamHandler = async (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      await allowPartial.promise;
      writeProviderData(response, chatChunk({ content: 'partial' }));
      await releaseProvider.promise;
      writeProviderData(response, chatChunk({ content: ' late' }));
      writeProviderData(response, chatChunk({}, 'stop'));
      response.end();
      providerFinished.resolve();
    };
    const flow = await startFlow(onStream);
    const { conversationId, generationId } = await createGeneration(flow);
    const reader = await openGenerationStream(flow, generationId);
    allowPartial.resolve();
    expect((await reader.nextEvent())?.event).toBe('content');

    await flow.root.users.setStatus(flow.user.id, 'disabled');
    const events = await readToEof(reader);
    const terminals = events.filter((event) => event.event === 'terminal');
    expect(terminals).toHaveLength(1);
    const terminal = terminals[0];
    if (terminal === undefined) throw new Error('Missing cancelled terminal event');
    expect(JSON.parse(terminal.data)).toMatchObject({ state: GenerationState.CANCELLED });
    expect((await request(flow, '/api/conversations')).response.status).toBe(401);
    const status = await request(flow, '/api/auth/session');
    expect(status.body).toMatchObject({ state: 'unauthenticated' });

    releaseProvider.resolve();
    await providerFinished.promise;
    const saved = await flow.root.conversations.readConversation(flow.user.id, conversationId);
    expect(saved.conversation.messages.at(-1)).toMatchObject({
      type: 'assistant',
      status: 'cancelled',
      body: 'partial',
    });
    await expectNoDurableArtifacts(flow);
  });

  it('INV-05/INV-17: completion-first drains one completed terminal before revocation returns 401', async () => {
    const allowPartial = deferred();
    const releaseProvider = deferred();
    const providerFinished = deferred();
    const parentReadStarted = deferred();
    const allowParentRead = deferred();
    cleanupGates.push(
      allowPartial.resolve,
      releaseProvider.resolve,
      providerFinished.resolve,
      parentReadStarted.resolve,
      allowParentRead.resolve,
    );
    const onStream: MockStreamHandler = async (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      await allowPartial.promise;
      writeProviderData(response, chatChunk({ content: 'partial' }));
      await releaseProvider.promise;
      writeProviderData(response, chatChunk({ content: ' complete' }));
      writeProviderData(response, chatChunk({}, 'stop'));
      response.end();
      providerFinished.resolve();
    };
    const flow = await startFlow(onStream);
    const { conversationId, generationId } = await createGeneration(flow);
    const reader = await openGenerationStream(flow, generationId);
    allowPartial.resolve();
    expect((await reader.nextEvent())?.event).toBe('content');
    const storage = await flow.root.conversations.storageForUser(flow.user.id);
    const readLocked = storage.readLocked.bind(storage);
    let intercept = true;
    storage.readLocked = async (conversationId) => {
      if (intercept) {
        intercept = false;
        parentReadStarted.resolve();
        await allowParentRead.promise;
      }
      return readLocked(conversationId);
    };

    releaseProvider.resolve();
    await parentReadStarted.promise;
    const disabling = flow.root.users.setStatus(flow.user.id, 'disabled');
    allowParentRead.resolve();
    await disabling;
    const events = await readToEof(reader);
    const terminals = events.filter((event) => event.event === 'terminal');
    expect(terminals).toHaveLength(1);
    const terminal = terminals[0];
    if (terminal === undefined) throw new Error('Missing completed terminal event');
    expect(JSON.parse(terminal.data)).toMatchObject({ state: GenerationState.COMPLETED });
    expect((await request(flow, '/api/conversations')).response.status).toBe(401);
    await providerFinished.promise;
    const saved = await flow.root.conversations.readConversation(flow.user.id, conversationId);
    expect(saved.conversation.messages.at(-1)).toMatchObject({
      type: 'assistant',
      status: 'complete',
      body: 'partial complete',
    });
    await expectNoDurableArtifacts(flow);
  });
});
