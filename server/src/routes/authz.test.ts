import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Express } from 'express';
import supertest from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import type { PublicUser } from '@shared/auth';
import { ErrorCode } from '@shared/errors';

import { createCompositionRoot, type CompositionRoot } from '../composition';
import { loadConfig } from '../config';
import { createLogger, type Logger } from '../logger';
import { startMockProvider, type RunningMockProvider } from '../testing/mock-provider';
import {
  concreteRoutePath,
  listRoutes,
  routeKey,
  type InventoriedRoute,
} from '../testing/route-inventory';

const PUBLIC_ROUTES = [
  'GET /api/health',
  'POST /api/auth/login',
  'POST /api/auth/register',
  'GET /api/auth/session',
].sort();
const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ORIGIN_PUBLIC = new Set(['POST /api/auth/login', 'POST /api/auth/register']);

interface Fixture {
  root: CompositionRoot;
  mock: RunningMockProvider;
  directory: string;
  logs: string[];
  close(): Promise<void>;
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
});

async function fixture(): Promise<Fixture> {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase4-authz-'));
  const mock = await startMockProvider();
  const logs: string[] = [];
  const logger: Logger = createLogger({
    level: 'debug',
    stream: { write: (chunk) => logs.push(chunk) },
  });
  const root = createCompositionRoot(
    loadConfig({
      DATA_DIR: directory,
      NODE_ENV: 'test',
      REGISTRATION_MODE: 'open',
      LLAMA_BASE_URL: mock.baseUrl,
      GENERATION_TTL_MS: '3600000',
      LOG_LEVEL: 'error',
    }),
    logger,
  );
  const result: Fixture = {
    root,
    mock,
    directory,
    logs,
    async close() {
      await root.close();
      await mock.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
  fixtures.push(result);
  await root.ready;
  return result;
}

async function createUser(ctx: Fixture, username: string, password: string): Promise<PublicUser> {
  return ctx.root.users.createUser({ username, password });
}

async function login(
  ctx: Fixture,
  username: string,
  password: string,
): Promise<{ agent: ReturnType<typeof supertest.agent>; response: supertest.Response }> {
  const agent = supertest.agent(ctx.root.app);
  const response = await agent
    .post('/api/auth/login')
    .set('Sec-Fetch-Site', 'same-origin')
    .send({ username, password })
    .expect(200);
  return { agent, response };
}

function routeRequest(
  app: Express,
  route: InventoriedRoute,
  agent?: ReturnType<typeof supertest.agent>,
): supertest.Test {
  const client = agent ?? supertest(app);
  const path = concreteRoutePath(route.path);
  switch (route.method) {
    case 'GET':
      return client.get(path);
    case 'POST':
      return client.post(path).send({});
    case 'PATCH':
      return client.patch(path).send({});
    case 'PUT':
      return client.put(path).send({});
    case 'DELETE':
      return client.delete(path);
    default:
      throw new Error(`Unsupported inventoried method ${route.method}`);
  }
}

function csrf(response: supertest.Response): string {
  return (response.body as { csrfToken: string }).csrfToken;
}

describe('enumerated route protection', () => {
  it('INV-14/INV-16: actual router inventory has auth on every non-public route and CSRF on every mutation', async () => {
    const ctx = await fixture();
    const routes = listRoutes(ctx.root.app);
    expect(routes.length).toBeGreaterThanOrEqual(16);
    const unprotected = routes
      .filter((route) => !route.handlers.includes(ctx.root.auth.requireAuth))
      .map(routeKey)
      .sort();
    expect(unprotected).toEqual(PUBLIC_ROUTES);
    for (const route of routes) {
      const key = routeKey(route);
      if (!STATE_CHANGING.has(route.method)) continue;
      if (ORIGIN_PUBLIC.has(key)) {
        expect(route.handlers).toContain(ctx.root.auth.requireSameOrigin);
      } else {
        expect(route.handlers).toContain(ctx.root.auth.requireCsrf);
      }
    }
  });

  it('INV-14: unauthenticated requests to every enumerated protected route return 401', async () => {
    const ctx = await fixture();
    const protectedRoutes = listRoutes(ctx.root.app).filter(
      (route) => !PUBLIC_ROUTES.includes(routeKey(route)),
    );
    expect(protectedRoutes.length).toBeGreaterThanOrEqual(12);
    for (const route of protectedRoutes) {
      const response = await routeRequest(ctx.root.app, route).expect(401);
      expect(response.body.error.code, routeKey(route)).toBe(ErrorCode.UNAUTHENTICATED);
    }
  });

  it('INV-16: missing and invalid CSRF fail on every enumerated protected mutation', async () => {
    const ctx = await fixture();
    await createUser(ctx, 'alice', 'password-one');
    const { agent } = await login(ctx, 'alice', 'password-one');
    const mutations = listRoutes(ctx.root.app).filter(
      (route) => STATE_CHANGING.has(route.method) && !ORIGIN_PUBLIC.has(routeKey(route)),
    );
    expect(mutations.length).toBeGreaterThanOrEqual(7);
    for (const route of mutations) {
      const missing = await routeRequest(ctx.root.app, route, agent).expect(403);
      expect(missing.body.error.code, routeKey(route)).toBe(ErrorCode.CSRF_INVALID);
      const invalid = await routeRequest(ctx.root.app, route, agent)
        .set('X-CSRF-Token', 'invalid')
        .expect(403);
      expect(invalid.body.error.code, routeKey(route)).toBe(ErrorCode.CSRF_INVALID);
    }
    for (const route of listRoutes(ctx.root.app).filter((route) =>
      ORIGIN_PUBLIC.has(routeKey(route)),
    )) {
      const response = await routeRequest(ctx.root.app, route).expect(403);
      expect(response.body.error.code).toBe(ErrorCode.CSRF_INVALID);
    }
  });
});

describe('HTTP multiuser isolation', () => {
  it('INV-14/INV-15: spoofed identity is ignored and cross-user read/write/delete/generation access is 404', async () => {
    const ctx = await fixture();
    const alice = await createUser(ctx, 'alice', 'password-one');
    await createUser(ctx, 'bob', 'password-two');
    const aliceLogin = await login(ctx, 'alice', 'password-one');
    const bobLogin = await login(ctx, 'bob', 'password-two');
    const aliceCsrf = csrf(aliceLogin.response);
    const bobCsrf = csrf(bobLogin.response);
    const created = await aliceLogin.agent
      .post('/api/conversations')
      .set('X-CSRF-Token', aliceCsrf)
      .send({})
      .expect(201);
    const conversationId = created.body.id as string;

    const bobList = await bobLogin.agent
      .get(`/api/conversations?userId=${alice.id}`)
      .set('X-User-Id', alice.id)
      .set('X-Local-User-Id', alice.id)
      .expect(200);
    expect(bobList.body.conversations).toEqual([]);
    await bobLogin.agent.get(`/api/conversations/${conversationId}`).expect(404);
    await bobLogin.agent
      .patch(`/api/conversations/${conversationId}`)
      .set('X-CSRF-Token', bobCsrf)
      .send({ title: 'stolen' })
      .expect(404);
    await bobLogin.agent
      .delete(`/api/conversations/${conversationId}`)
      .set('X-CSRF-Token', bobCsrf)
      .expect(404);
    const crossPost = await bobLogin.agent
      .post('/api/generations')
      .set('X-CSRF-Token', bobCsrf)
      .send({ conversationId, model: 'mock-model', content: 'cross-user' })
      .expect(404);
    expect(crossPost.body.error.details.persistence).toBe('none');

    const generation = await aliceLogin.agent
      .post('/api/generations')
      .set('X-CSRF-Token', aliceCsrf)
      .send({ conversationId, model: 'mock-model', content: 'alice only' })
      .expect(202);
    const generationId = generation.body.generationId as string;
    const stream = await aliceLogin.agent
      .get(`/api/generations/${generationId}/stream`)
      .expect(200);
    expect(stream.text).toContain('event: terminal');
    expect((await ctx.root.manager.getRecord(alice.id, generationId)).ownerId).toBe(alice.id);

    const snapshot = await bobLogin.agent.get(`/api/generations/${generationId}`).expect(404);
    expect(snapshot.body.error.code).toBe(ErrorCode.GENERATION_NOT_FOUND);
    await bobLogin.agent.get(`/api/generations/${generationId}/stream`).expect(404);
    const cancel = await bobLogin.agent
      .post(`/api/generations/${generationId}/cancel`)
      .set('X-CSRF-Token', bobCsrf)
      .send({})
      .expect(404);
    expect(cancel.body.error.code).toBe(ErrorCode.GENERATION_NOT_FOUND);
    expect(
      (await aliceLogin.agent.get(`/api/conversations/${conversationId}`).expect(200)).body.messages
        .length,
    ).toBeGreaterThan(1);
    expect((await bobLogin.agent.get('/api/conversations').expect(200)).body.conversations).toEqual(
      [],
    );

    const exposed = JSON.stringify([
      created.body,
      generation.body,
      snapshot.body,
      cancel.body,
      aliceLogin.response.body,
      bobLogin.response.body,
    ]);
    expect(exposed).not.toContain('passwordHash');
    expect(exposed).not.toContain('password-one');
    expect(exposed).not.toContain('password-two');
  });

  it('INV-14: source check finds no request-derived identity or production LOCAL_USER_ID path', async () => {
    const directory = fileURLToPath(new URL('.', import.meta.url));
    const files = (await readdir(directory)).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );
    for (const file of files) {
      const source = await readFile(path.join(directory, file), 'utf8');
      expect(source, file).not.toMatch(/LOCAL_USER_ID|localUserId|resolveLocalUserId/);
      expect(source, file).not.toMatch(/req\.headers|req\.query|x-user-id|x-local-user-id/i);
      expect(source, file).not.toMatch(/req\.(?:body|params)\.(?:userId|ownerId)/);
    }
    const conversations = await readFile(path.join(directory, 'conversations.ts'), 'utf8');
    const generations = await readFile(path.join(directory, 'generations.ts'), 'utf8');
    expect(conversations).toContain('authenticatedRequest(req).user.id');
    expect(generations).toContain('authenticatedRequest(req).user.id');
    const composition = await readFile(new URL('../composition.ts', import.meta.url), 'utf8');
    expect(composition).not.toMatch(/LOCAL_USER_ID|resolveLocalUserId/);
  });

  it('INV-03: password hashes, raw passwords, and session secrets stay out of responses and logs', async () => {
    const ctx = await fixture();
    const user = await createUser(ctx, 'alice', 'password-one');
    const { response } = await login(ctx, 'alice', 'password-one');
    const canonical = JSON.parse(
      await readFile(path.join(ctx.directory, user.id, 'user.json'), 'utf8'),
    ) as { passwordHash: string };
    const setCookie = response.headers['set-cookie'] as unknown as string[];
    const encodedToken = setCookie[0]?.split(';', 1)[0]?.split('=')[1];
    if (encodedToken === undefined) throw new Error('Missing session token cookie');
    const rawToken = decodeURIComponent(encodedToken);
    const body = JSON.stringify(response.body);
    expect(body).not.toContain(canonical.passwordHash);
    expect(body).not.toContain('password-one');
    expect(body).not.toContain(rawToken);
    const logs = ctx.logs.join('');
    expect(logs).not.toContain(canonical.passwordHash);
    expect(logs).not.toContain('password-one');
    expect(logs).not.toContain(rawToken);
    expect(logs).not.toContain(response.body.csrfToken);
  });
});
