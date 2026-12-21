import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { isSessionResponse, type PublicUser } from '../shared/src/auth';
import type { ConversationDetail } from '../shared/src/conversation';
import { ErrorCode, type ApiErrorBody } from '../shared/src/errors';
import {
  GenerationState,
  isPersistentGenerationCreated,
  isProviderModelsResponse,
  isProvidersResponse,
  type GenerationSnapshot,
  type PersistentGenerationCreated,
  type ProviderModelGroup,
} from '../shared/src/generation';
import { createCompositionRoot, type CompositionRoot } from '../server/src/composition';
import { loadConfig } from '../server/src/config';
import { AppError } from '../server/src/errors/app-error';
import { createNullLogger } from '../server/src/logger';
import { createGuardedFetch } from '../server/src/providers/guarded-fetch';
import { createSsrfPolicy, type ProviderDnsResolver } from '../server/src/providers/ssrf';
import {
  chatChunk,
  startMockProvider,
  writeProviderData,
  type MockStreamHandler,
  type RunningMockProvider,
} from '../server/src/testing/mock-provider';

interface Login {
  user: PublicUser;
  cookie: string;
  csrfToken: string;
}

function headers(login: Login, stateChanging = false): Record<string, string> {
  return {
    Accept: 'application/json',
    Cookie: login.cookie,
    ...(stateChanging
      ? { 'Content-Type': 'application/json', 'X-CSRF-Token': login.csrfToken }
      : {}),
  };
}

async function login(baseUrl: string, username: string, password: string): Promise<Login> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({ username, password }),
  });
  const body: unknown = await response.json();
  assert.equal(response.status, 200);
  assert.ok(isSessionResponse(body) && body.state === 'authenticated');
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0];
  assert.ok(cookie !== undefined);
  return { user: body.user, cookie, csrfToken: body.csrfToken };
}

function answerStream(answer: string): MockStreamHandler {
  return async (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    writeProviderData(response, chatChunk({ content: answer }));
    writeProviderData(response, chatChunk({}, 'stop'));
    writeProviderData(response, '[DONE]');
    response.end();
  };
}

function writeModels(response: Parameters<MockStreamHandler>[1], ids: readonly string[]): void {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(
    JSON.stringify({
      object: 'list',
      data: ids.map((id) => ({
        id,
        object: 'model',
        owned_by: 'mock-upstream-owner',
        context_length: 8192,
      })),
    }),
  );
}

async function postPair(
  baseUrl: string,
  login: Login,
  conversationId: string,
  providerId: string,
  model: string,
  content: string,
): Promise<Response> {
  return fetch(`${baseUrl}/api/generations`, {
    method: 'POST',
    headers: headers(login, true),
    body: JSON.stringify({ conversationId, providerId, model, content }),
  });
}

async function createdPair(response: Response): Promise<PersistentGenerationCreated> {
  const body: unknown = await response.json();
  assert.equal(response.status, 202);
  assert.ok(isPersistentGenerationCreated(body));
  return body;
}

async function observeTerminal(
  root: CompositionRoot,
  userId: string,
  generationId: string,
): Promise<GenerationSnapshot> {
  let resolveTerminal!: (snapshot: GenerationSnapshot) => void;
  const terminal = new Promise<GenerationSnapshot>((resolve) => {
    resolveTerminal = resolve;
  });
  const observation = await root.manager.observe(userId, generationId, {
    send(event) {
      if (event.event === 'terminal') resolveTerminal(event.data as GenerationSnapshot);
    },
  });
  if (observation.terminal) return root.manager.getSnapshot(userId, generationId);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      terminal,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for generation')), 5_000);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function group(body: { providers: ProviderModelGroup[] }, id: string): ProviderModelGroup {
  const found = body.providers.find((candidate) => candidate.providerId === id);
  assert.ok(found !== undefined, `missing provider group ${id}`);
  return found;
}

async function expectSafeError(
  response: Response,
  status: number,
  code: ErrorCode,
): Promise<ApiErrorBody> {
  const body = (await response.json()) as ApiErrorBody;
  assert.equal(response.status, status);
  assert.equal(body.error.code, code);
  assert.deepEqual(body.error.details, { persistence: 'none' });
  return body;
}

async function main(): Promise<void> {
  const mocks: RunningMockProvider[] = [];
  const sockets = new Set<Socket>();
  let root: CompositionRoot | undefined;
  let appServer: Server | undefined;
  let dataDir: string | undefined;
  const publicPayloads: unknown[] = [];
  let cleanupFailed = false;

  try {
    const a = await startMockProvider({
      apiKey: 'verify-a-secret',
      onModels: (_request, response) => writeModels(response, ['shared', 'a-only']),
      onStream: answerStream('A-answer'),
    });
    mocks.push(a);
    let bFails = false;
    const b = await startMockProvider({
      apiKey: 'verify-b-secret',
      onModels: (_request, response) => {
        if (bFails) {
          response.writeHead(500, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: 'sensitive-discovery-failure' }));
          return;
        }
        writeModels(response, ['shared', 'b-only']);
      },
      onStream: answerStream('B-answer'),
    });
    mocks.push(b);
    const redirect = await startMockProvider({
      onModels: (_request, response) => {
        response.writeHead(302, { Location: `${b.baseUrl}/v1/models` });
        response.end();
      },
    });
    mocks.push(redirect);

    dataDir = await mkdtemp(path.join(tmpdir(), 'chatds-verify-providers-'));
    await mkdir(path.join(dataDir, '_system'), { recursive: true, mode: 0o700 });
    const providerEntry = (id: string, name: string, baseUrl: string, apiKey?: string) => ({
      id,
      name,
      kind: 'openai-compatible',
      baseUrl,
      ...(apiKey !== undefined ? { apiKey } : {}),
      timeoutMs: 1_000,
      capabilities: { tools: false, requestTokenCount: false },
    });
    await writeFile(
      path.join(dataDir, '_system', 'providers.json'),
      `${JSON.stringify(
        [
          providerEntry('a', 'Provider A', a.baseUrl, 'verify-a-secret'),
          providerEntry('b', 'Provider B', b.baseUrl, 'verify-b-secret'),
          providerEntry('redirect', 'Redirect', redirect.baseUrl),
          providerEntry('metadata', 'Metadata', 'http://169.254.169.254'),
        ],
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    const config = loadConfig({
      DATA_DIR: dataDir,
      NODE_ENV: 'development',
      LOG_LEVEL: 'error',
      PROVIDER_TIMEOUT_MS: '1000',
      PROVIDER_DISCOVERY_TTL_MS: '30000',
      DEFAULT_CONTEXT_TOKENS: '4096',
      MAX_OUTPUT_TOKENS: '64',
      GENERATION_TTL_MS: '60000',
      GENERATION_CAP: '10',
    });
    root = createCompositionRoot(config, createNullLogger());
    await root.ready;
    const user = await root.users.createUser({
      username: 'provider-verify',
      password: 'verify-password',
      role: 'admin',
    });
    appServer = createServer(root.app);
    appServer.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      appServer?.once('error', reject);
      appServer?.listen(0, '127.0.0.1', () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;

    for (const route of ['/api/providers', '/api/models']) {
      const denied = await fetch(`${baseUrl}${route}`);
      assert.equal(denied.status, 401);
      assert.equal(((await denied.json()) as ApiErrorBody).error.code, ErrorCode.UNAUTHENTICATED);
    }
    const session = await login(baseUrl, user.username, 'verify-password');

    const providersResponse = await fetch(`${baseUrl}/api/providers`, {
      headers: headers(session),
    });
    const providersBody: unknown = await providersResponse.json();
    assert.equal(providersResponse.status, 200);
    assert.ok(isProvidersResponse(providersBody));
    publicPayloads.push(providersBody);
    assert.deepEqual(
      providersBody.providers.map((provider) => provider.id),
      ['a', 'b', 'redirect', 'metadata'],
    );
    assert.equal(
      providersBody.providers.find((provider) => provider.id === 'metadata')?.status,
      'disabled',
    );

    const modelsResponse = await fetch(`${baseUrl}/api/models`, { headers: headers(session) });
    const modelsBody: unknown = await modelsResponse.json();
    assert.equal(modelsResponse.status, 200);
    assert.ok(isProviderModelsResponse(modelsBody));
    publicPayloads.push(modelsBody);
    assert.deepEqual(
      group(modelsBody, 'a').models.map((model) => model.id),
      ['shared', 'a-only'],
    );
    assert.deepEqual(
      group(modelsBody, 'b').models.map((model) => model.id),
      ['shared', 'b-only'],
    );
    assert.equal(group(modelsBody, 'redirect').status, 'unavailable');
    assert.deepEqual(group(modelsBody, 'redirect').models, []);
    assert.equal(group(modelsBody, 'metadata').status, 'disabled');
    assert.equal('contextLength' in group(modelsBody, 'a').models[0]!, false);

    const conversationResponse = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: headers(session, true),
      body: '{}',
    });
    assert.equal(conversationResponse.status, 201);
    const conversation = (await conversationResponse.json()) as { id: string };
    const first = await createdPair(
      await postPair(baseUrl, session, conversation.id, 'a', 'shared', 'first question'),
    );
    const firstSnapshot = await observeTerminal(root, session.user.id, first.generationId);
    assert.equal(firstSnapshot.state, GenerationState.COMPLETED);
    assert.equal(firstSnapshot.content, 'A-answer');
    assert.equal(firstSnapshot.providerId, 'a');
    publicPayloads.push(firstSnapshot);

    const second = await createdPair(
      await postPair(baseUrl, session, conversation.id, 'b', 'shared', 'second question'),
    );
    const secondSnapshot = await observeTerminal(root, session.user.id, second.generationId);
    assert.equal(secondSnapshot.state, GenerationState.COMPLETED);
    assert.equal(secondSnapshot.content, 'B-answer');
    assert.equal(secondSnapshot.providerId, 'b');
    publicPayloads.push(secondSnapshot);

    const detailResponse = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
      headers: headers(session),
    });
    const detail = (await detailResponse.json()) as ConversationDetail;
    assert.equal(detailResponse.status, 200);
    const assistants = detail.messages.filter((block) => block.type === 'assistant');
    assert.deepEqual(
      assistants.map((block) => (block.type === 'assistant' ? block.provider : undefined)),
      ['a', 'b'],
    );
    const bChat = [...b.requests]
      .reverse()
      .find((request) => request.url === '/v1/chat/completions');
    assert.ok(bChat !== undefined);
    assert.deepEqual((bChat.body as { messages: unknown }).messages, [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'A-answer' },
      { role: 'user', content: 'second question' },
    ]);

    const errorBodies = [
      await expectSafeError(
        await postPair(baseUrl, session, conversation.id, 'missing', 'shared', 'rejected'),
        400,
        ErrorCode.PROVIDER_NOT_FOUND,
      ),
      await expectSafeError(
        await postPair(baseUrl, session, conversation.id, 'a', 'missing', 'rejected'),
        400,
        ErrorCode.MODEL_NOT_FOUND,
      ),
      await expectSafeError(
        await postPair(baseUrl, session, conversation.id, 'b', 'a-only', 'rejected'),
        400,
        ErrorCode.MODEL_NOT_FOUND,
      ),
    ];
    publicPayloads.push(...errorBodies);
    const afterErrors = (await (
      await fetch(`${baseUrl}/api/conversations/${conversation.id}`, { headers: headers(session) })
    ).json()) as ConversationDetail;
    assert.equal(afterErrors.messages.length, detail.messages.length);

    // A real manual refresh failure marks the last-good B list stale even
    // though its original TTL is still fresh; recovery replaces it only on success.
    bFails = true;
    await assert.rejects(root.providers.refreshProviderModels('b'), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, ErrorCode.PROVIDER_ERROR);
      return true;
    });
    const staleResponse = await fetch(`${baseUrl}/api/models`, { headers: headers(session) });
    const staleBody: unknown = await staleResponse.json();
    assert.ok(isProviderModelsResponse(staleBody));
    assert.equal(group(staleBody, 'b').stale, true);
    assert.deepEqual(
      group(staleBody, 'b').models.map((model) => model.id),
      ['shared', 'b-only'],
    );
    publicPayloads.push(staleBody);
    await assert.rejects(root.providers.refreshProviderModels('b'));
    bFails = false;
    assert.equal((await root.providers.refreshProviderModels('b')).status, 'ready');

    // Redirect refusal is a real upstream flow and must not touch Location.
    const bRequestsBeforeRedirect = b.requests.length;
    await assert.rejects(root.providers.refreshProviderModels('redirect'), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, ErrorCode.PROVIDER_ERROR);
      return true;
    });
    assert.equal(b.requests.length, bRequestsBeforeRedirect);

    const aRequestsBeforeDenied = a.requests.length;
    const deniedFetch = createGuardedFetch({
      policy: createSsrfPolicy({ allowPrivate: false }),
    });
    await assert.rejects(deniedFetch(`${a.baseUrl}/v1/models`), (error: unknown) => {
      assert.equal((error as { code?: string }).code, ErrorCode.ENDPOINT_NOT_ALLOWED);
      return true;
    });
    assert.equal(a.requests.length, aRequestsBeforeDenied);
    await assert.rejects(
      createGuardedFetch()('http://169.254.169.254/latest/meta-data'),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, ErrorCode.ENDPOINT_NOT_ALLOWED);
        return true;
      },
    );

    // A test resolver would rebind on its second call. The real request must
    // use the first checked address and never perform that second resolution.
    let resolutions = 0;
    const resolver: ProviderDnsResolver = async () => {
      resolutions += 1;
      return [{ address: resolutions === 1 ? '127.0.0.1' : '127.0.0.2', family: 4 }];
    };
    const port = new URL(a.baseUrl).port;
    const pinnedResponse = await createGuardedFetch({ resolveDns: resolver })(
      `http://provider.test:${port}/v1/models`,
      { headers: { Authorization: 'Bearer verify-a-secret' } },
    );
    assert.equal(pinnedResponse.status, 200);
    await pinnedResponse.json();
    assert.equal(resolutions, 1);

    const exposed = JSON.stringify(publicPayloads);
    assert.equal(exposed.includes('verify-a-secret'), false);
    assert.equal(exposed.includes('verify-b-secret'), false);
    assert.equal(exposed.includes('mock-upstream-owner'), false);
    assert.equal(exposed.includes('sensitive-discovery-failure'), false);
    assert.equal(exposed.includes('apiKey'), false);
    console.log(
      'verify:providers: PASS — real auth, two providers, A→B continuity, discovery/stale refresh, pair errors, and SSRF pinning/redirect denial',
    );
  } finally {
    const cleanups: Promise<unknown>[] = [];
    if (appServer !== undefined) {
      cleanups.push(
        (async () => {
          for (const socket of sockets) socket.destroy();
          if (appServer?.listening) {
            await new Promise<void>((resolve) => appServer?.close(() => resolve()));
          }
        })(),
      );
    }
    if (root !== undefined) cleanups.push(root.close());
    const results = await Promise.allSettled(cleanups);
    const mockResults = await Promise.allSettled(mocks.map((mock) => mock.close()));
    const directoryResults =
      dataDir === undefined
        ? []
        : await Promise.allSettled([rm(dataDir, { recursive: true, force: true })]);
    cleanupFailed = [...results, ...mockResults, ...directoryResults].some(
      (result) => result.status === 'rejected',
    );
  }
  assert.equal(cleanupFailed, false, 'provider verification cleanup failed');
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(`verify:providers: FAIL — ${message}`);
  process.exit(1);
});
