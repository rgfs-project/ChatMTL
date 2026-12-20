import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import express, { type Express } from 'express';
import supertest from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { ErrorCode } from '@shared/errors';

import { AuthService } from '../auth/auth-service';
import { AuthRateLimiter } from '../auth/rate-limiter';
import { SessionStore } from '../auth/session-store';
import { isPromotion, UserRegistry } from '../auth/user-registry';
import { createErrorHandler } from '../middleware/error-handler';
import { notFoundHandler } from '../middleware/not-found';
import { createNullLogger } from '../logger';
import { DataPaths } from '../storage/paths';
import { FastPasswordHasher } from '../testing/auth';
import { createAuthRouter } from './auth';

interface Fixture {
  app: Express;
  auth: AuthService;
  users: UserRegistry;
  directory: string;
  setNow(value: number): void;
  close(): Promise<void>;
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
});

async function fixture(
  options: {
    registrationMode?: 'closed' | 'open';
    secureCookie?: boolean;
    sessionAbsoluteTtlMs?: number;
    sessionIdleTtlMs?: number;
  } = {},
): Promise<Fixture> {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase4-auth-routes-'));
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  const paths = new DataPaths(directory);
  const logger = createNullLogger();
  const sessions = new SessionStore({
    paths,
    absoluteTtlMs: options.sessionAbsoluteTtlMs ?? 60_000,
    idleTtlMs: options.sessionIdleTtlMs ?? 30_000,
    now: () => now,
  });
  const users = new UserRegistry({
    paths,
    logger,
    now: () => now,
    passwordHasher: new FastPasswordHasher(),
  });
  users.setPrivilegeChangeHandler(async (change) => {
    if (!isPromotion(change)) await sessions.revokeAllUser(change.current.id);
  });
  const auth = new AuthService({
    users,
    sessions,
    rateLimiter: new AuthRateLimiter({ now: () => now }),
    registrationMode: options.registrationMode ?? 'closed',
    secureCookie: options.secureCookie ?? false,
  });
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use(createAuthRouter(auth));
  app.get('/api/protected', auth.requireAuth, (req, res) => {
    res.status(200).json({ user: req.auth?.user });
  });
  app.post('/api/protected', auth.requireAuth, auth.requireCsrf, (_req, res) => {
    res.status(204).end();
  });
  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));
  const result: Fixture = {
    app,
    auth,
    users,
    directory,
    setNow(value: number) {
      now = value;
    },
    async close() {
      auth.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
  fixtures.push(result);
  await users.initialize();
  return result;
}

async function createUser(ctx: Fixture, username = 'alice', password = 'old-password') {
  return ctx.users.createUser({ username, password });
}

function login(
  agent: ReturnType<typeof supertest.agent>,
  username = 'alice',
  password = 'old-password',
) {
  return agent
    .post('/api/auth/login')
    .set('Sec-Fetch-Site', 'same-origin')
    .send({ username, password });
}

function setCookieHeaders(response: supertest.Response): string[] {
  const value: unknown = response.headers['set-cookie'];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) return value;
  throw new Error('Expected Set-Cookie response headers');
}

function sessionCookie(response: supertest.Response): string {
  const first = setCookieHeaders(response)[0];
  if (first === undefined) throw new Error('Expected a session cookie');
  return first.split(';', 1)[0] ?? first;
}

describe('authentication routes', () => {
  it('INV-16: closed registration is rejected and open registration requires explicit login', async () => {
    const closed = await fixture();
    const closedResponse = await supertest(closed.app)
      .post('/api/auth/register')
      .set('Sec-Fetch-Site', 'same-origin')
      .send({ username: 'newuser', password: 'secret' })
      .expect(403);
    expect(closedResponse.body.error.code).toBe(ErrorCode.REGISTRATION_CLOSED);
    expect(await closed.users.listPublicUsers()).toEqual([]);

    const open = await fixture({ registrationMode: 'open', secureCookie: true });
    const agent = supertest.agent(open.app);
    const registered = await agent
      .post('/api/auth/register')
      .set('Sec-Fetch-Site', 'same-origin')
      .send({ username: 'NewUser', password: 'secret' })
      .expect(201);
    expect(registered.body).toMatchObject({
      registrationMode: 'open',
      user: { username: 'newuser', role: 'user', status: 'active' },
    });
    expect(JSON.stringify(registered.body)).not.toContain('passwordHash');
    expect(JSON.stringify(registered.body)).not.toContain('secret');
    expect((await agent.get('/api/auth/session').expect(200)).body.state).toBe('unauthenticated');

    const loggedIn = await login(agent, 'newuser', 'secret').expect(200);
    const cookieFlags = setCookieHeaders(loggedIn)[0] ?? '';
    expect(cookieFlags).toContain('Secure');
    expect(cookieFlags).toContain('HttpOnly');
    expect(cookieFlags).toContain('SameSite=Lax');
    expect(loggedIn.body).toMatchObject({
      state: 'authenticated',
      user: { username: 'newuser' },
      registrationMode: 'open',
    });
    expect(JSON.stringify(loggedIn.body)).not.toContain('passwordHash');
    const status = await supertest(open.app)
      .get('/api/auth/session')
      .set('Cookie', sessionCookie(loggedIn))
      .expect(200);
    expect(status.body).toEqual(loggedIn.body);
    expect(status.body.csrfToken).toBe(loggedIn.body.csrfToken);
  });

  it('INV-16: login/register origin checks and protected-route CSRF fail closed', async () => {
    const ctx = await fixture();
    await createUser(ctx);
    for (const headers of [
      {},
      { Origin: 'https://evil.example' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      const response = await supertest(ctx.app)
        .post('/api/auth/login')
        .set(headers)
        .send({ username: 'alice', password: 'old-password' })
        .expect(403);
      expect(response.body.error.code).toBe(ErrorCode.CSRF_INVALID);
    }
    await supertest(ctx.app)
      .post('/api/auth/login')
      .set('Host', 'chatds.test')
      .set('Origin', 'http://chatds.test')
      .send({ username: 'alice', password: 'old-password' })
      .expect(200);

    const agent = supertest.agent(ctx.app);
    await login(agent).expect(200);
    await agent.post('/api/protected').send({}).expect(403);
    await agent.post('/api/protected').set('X-CSRF-Token', 'wrong').send({}).expect(403);
    const status = await agent.get('/api/auth/session').expect(200);
    await agent
      .post('/api/protected')
      .set('X-CSRF-Token', status.body.csrfToken)
      .send({})
      .expect(204);
    await supertest(ctx.app).get('/api/protected').expect(401);
  });

  it('INV-17: login rotates a fixated session and revokes the previous token', async () => {
    const ctx = await fixture();
    await createUser(ctx);
    const agent = supertest.agent(ctx.app);
    const first = await login(agent).expect(200);
    const firstCookie = sessionCookie(first);
    const second = await login(agent).expect(200);
    const secondCookie = sessionCookie(second);
    expect(secondCookie).not.toBe(firstCookie);
    expect(second.body.csrfToken).not.toBe(first.body.csrfToken);

    const old = await supertest(ctx.app)
      .get('/api/auth/session')
      .set('Cookie', firstCookie)
      .expect(200);
    expect(old.body.state).toBe('unauthenticated');
    const current = await supertest(ctx.app)
      .get('/api/auth/session')
      .set('Cookie', secondCookie)
      .expect(200);
    expect(current.body.state).toBe('authenticated');
  });

  it('INV-17: logout requires CSRF and invalidates the server-side session', async () => {
    const ctx = await fixture();
    await createUser(ctx);
    const agent = supertest.agent(ctx.app);
    const loggedIn = await login(agent).expect(200);
    await agent.post('/api/auth/logout').send({}).expect(403);
    await agent
      .post('/api/auth/logout')
      .set('X-CSRF-Token', loggedIn.body.csrfToken)
      .send({})
      .expect(204);
    const protectedResponse = await agent.get('/api/protected').expect(401);
    expect(protectedResponse.body.error.code).toBe(ErrorCode.UNAUTHENTICATED);
  });

  it('INV-17: promotion rotates the session token and preserves CSRF and the fresh role', async () => {
    const ctx = await fixture();
    const user = await createUser(ctx);
    const agent = supertest.agent(ctx.app);
    const loggedIn = await login(agent).expect(200);
    const originalCookie = sessionCookie(loggedIn);
    const originalCsrf = loggedIn.body.csrfToken;
    await ctx.users.setRole(user.id, 'admin');

    const promoted = await agent.get('/api/protected').expect(200);
    expect(promoted.body.user.role).toBe('admin');
    expect(sessionCookie(promoted)).not.toBe(originalCookie);
    await agent.post('/api/protected').set('X-CSRF-Token', originalCsrf).send({}).expect(204);

    const old = await supertest(ctx.app)
      .get('/api/auth/session')
      .set('Cookie', originalCookie)
      .expect(200);
    expect(old.body.state).toBe('unauthenticated');
    const current = await agent.get('/api/auth/session').expect(200);
    expect(current.body.state).toBe('authenticated');
    expect(current.body.user.role).toBe('admin');
    expect(current.body.csrfToken).toBe(originalCsrf);
  });

  it('INV-17: demotion revokes every session immediately', async () => {
    const ctx = await fixture();
    const user = await createUser(ctx);
    await ctx.users.setRole(user.id, 'admin');
    const first = supertest.agent(ctx.app);
    const second = supertest.agent(ctx.app);
    expect((await login(first).expect(200)).body.user.role).toBe('admin');
    expect((await login(second).expect(200)).body.user.role).toBe('admin');

    await ctx.users.setRole(user.id, 'user');

    await first.get('/api/protected').expect(401);
    await second.get('/api/protected').expect(401);
    expect((await first.get('/api/auth/session').expect(200)).body.state).toBe('unauthenticated');
    expect((await second.get('/api/auth/session').expect(200)).body.state).toBe('unauthenticated');
    expect((await login(first).expect(200)).body.user.role).toBe('user');
  });

  it('INV-17: disabled and missing users are rejected after revocation', async () => {
    const ctx = await fixture();
    const user = await createUser(ctx);
    const agent = supertest.agent(ctx.app);
    await login(agent).expect(200);
    await ctx.users.setStatus(user.id, 'disabled');
    await agent.get('/api/protected').expect(401);
    const disabledLogin = await login(agent).expect(401);
    expect(disabledLogin.body.error.code).toBe(ErrorCode.UNAUTHENTICATED);
    expect((await ctx.users.getPublicById(user.id))?.status).toBe('disabled');
  });

  it('INV-17: password change requires the current password and rotates all sessions', async () => {
    const ctx = await fixture();
    const user = await createUser(ctx);
    const first = supertest.agent(ctx.app);
    const second = supertest.agent(ctx.app);
    const firstLogin = await login(first).expect(200);
    const originalCookie = sessionCookie(firstLogin);
    await login(second).expect(200);
    const before = await first.get('/api/auth/session').expect(200);
    await first
      .post('/api/auth/password')
      .set('X-CSRF-Token', before.body.csrfToken)
      .send({ currentPassword: 'wrong', newPassword: 'new-password' })
      .expect(403);
    const changed = await first
      .post('/api/auth/password')
      .set('X-CSRF-Token', before.body.csrfToken)
      .send({ currentPassword: 'old-password', newPassword: 'new-password' })
      .expect(200);
    expect(changed.body.csrfToken).not.toBe(before.body.csrfToken);
    expect(changed.body.user.updatedAt > before.body.user.updatedAt).toBe(true);
    await second.get('/api/protected').expect(401);

    const oldSession = await supertest(ctx.app)
      .get('/api/auth/session')
      .set('Cookie', originalCookie)
      .expect(200);
    expect(oldSession.body.state).toBe('unauthenticated');
    await first.get('/api/protected').expect(200);
    await login(supertest.agent(ctx.app), user.username, 'old-password').expect(401);
    await login(supertest.agent(ctx.app), user.username, 'new-password').expect(200);
  });

  it('INV-15: concurrent open registration is case-insensitively unique', async () => {
    const ctx = await fixture({ registrationMode: 'open' });
    const attempt = (username: string) =>
      supertest(ctx.app)
        .post('/api/auth/register')
        .set('Sec-Fetch-Site', 'same-origin')
        .send({ username, password: 'secret' });
    const responses = await Promise.all([attempt('Concurrent'), attempt('concurrent')]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(await ctx.users.listPublicUsers()).toHaveLength(1);
  });

  it('INV-29: login limits IP+username attempts, returns Retry-After, and resets', async () => {
    const ctx = await fixture();
    await createUser(ctx);
    const agent = supertest.agent(ctx.app);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await login(agent, attempt % 2 === 0 ? 'alice' : 'ALICE', 'wrong').expect(401);
    }
    const limited = await login(agent, 'alice', 'wrong').expect(429);
    expect(limited.body.error.code).toBe(ErrorCode.RATE_LIMITED);
    expect(limited.headers['retry-after']).toBe('900');
    await login(supertest.agent(ctx.app), 'someone-else', 'wrong').expect(401);
    ctx.setNow(Date.parse('2026-01-01T00:15:00.000Z'));
    await login(agent, 'alice', 'old-password').expect(200);
  });

  it('INV-29: register limits per IP and periodic cleanup resets the window', async () => {
    const ctx = await fixture({ registrationMode: 'open' });
    const register = (username: string) =>
      supertest(ctx.app)
        .post('/api/auth/register')
        .set('Sec-Fetch-Site', 'same-origin')
        .send({ username, password: 'secret' });
    await register('user-one').expect(201);
    await register('user-two').expect(201);
    await register('user-three').expect(201);
    const limited = await register('user-four').expect(429);
    expect(limited.body.error.code).toBe(ErrorCode.RATE_LIMITED);
    expect(limited.headers['retry-after']).toBe('3600');
    ctx.setNow(Date.parse('2026-01-01T01:00:00.000Z'));
    ctx.auth.rateLimiter.cleanup();
    expect(ctx.auth.rateLimiter.entryCount).toBe(0);
    await register('user-four').expect(201);
  });

  it('INV-29: password change limits per user and resets after one hour', async () => {
    const ctx = await fixture({
      sessionAbsoluteTtlMs: 2 * 60 * 60 * 1000,
      sessionIdleTtlMs: 2 * 60 * 60 * 1000,
    });
    await createUser(ctx);
    const agent = supertest.agent(ctx.app);
    const loggedIn = await login(agent).expect(200);
    const change = (currentPassword: string) =>
      agent
        .post('/api/auth/password')
        .set('X-CSRF-Token', loggedIn.body.csrfToken)
        .send({ currentPassword, newPassword: 'new-password' });
    await change('wrong').expect(403);
    await change('wrong').expect(403);
    await change('wrong').expect(403);
    const limited = await change('old-password').expect(429);
    expect(limited.body.error.code).toBe(ErrorCode.RATE_LIMITED);
    expect(limited.headers['retry-after']).toBe('3600');
    ctx.setNow(Date.parse('2026-01-01T01:00:00.000Z'));
    await change('old-password').expect(200);
  });
});
