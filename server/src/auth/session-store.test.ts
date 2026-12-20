import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { Request, Response } from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import type { PublicUser } from '@shared/auth';

import { DataPaths } from '../storage/paths';
import { clearSessionCookie, readSessionCookie, setSessionCookie } from './session-cookie';
import { SessionStore } from './session-store';

const directories: string[] = [];
const stores: SessionStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function user(id: string, username: string): PublicUser {
  return {
    id,
    username,
    role: 'user',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const FIRST = user('11111111-1111-1111-1111-111111111111', 'first');
const SECOND = user('22222222-2222-2222-2222-222222222222', 'second');

async function fixture(absoluteTtlMs = 10_000, idleTtlMs = 500) {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase4-sessions-'));
  directories.push(directory);
  let now = 1_000;
  const paths = new DataPaths(directory);
  const store = new SessionStore({
    paths,
    absoluteTtlMs,
    idleTtlMs,
    now: () => now,
    cleanupIntervalMs: 60_000,
  });
  stores.push(store);
  return {
    directory,
    paths,
    store,
    setNow(value: number) {
      now = value;
    },
  };
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

describe('server-side session storage', () => {
  it('INV-03: stores only a hashed login token and sets secure cookie flags', async () => {
    const { paths, store } = await fixture();
    const created = await store.create(FIRST);
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const target = paths.sessionPath(tokenHash(created.token));
    const raw = await readFile(target, 'utf8');
    expect(raw).not.toContain(created.token);
    expect(raw).toContain(created.csrfToken);
    expect(JSON.parse(raw)).toMatchObject({
      version: 1,
      userId: FIRST.id,
      userRole: FIRST.role,
      userUpdatedAt: FIRST.updatedAt,
    });

    const req = {
      headers: { cookie: `other=value; chatds_session=${encodeURIComponent(created.token)}` },
    } as Request;
    expect(readSessionCookie(req)).toBe(created.token);
    const cookies: string[] = [];
    const res = {
      append: (_name: string, value: string) => cookies.push(value),
    } as unknown as Response;
    setSessionCookie(res, created.token, true);
    expect(cookies[0]).toContain('HttpOnly');
    expect(cookies[0]).toContain('SameSite=Lax');
    expect(cookies[0]).toContain('Secure');
    expect(cookies[0]).toContain('Path=/');
    clearSessionCookie(res, true);
    expect(cookies[1]).toContain('Max-Age=0');

    const authenticated = await store.authenticate(created.token);
    expect(authenticated?.record.csrfToken).toBe(created.csrfToken);
    expect(authenticated?.tokenHash).toBe(tokenHash(created.token));
    expect(JSON.stringify(authenticated)).not.toContain(created.token);
  });

  it('INV-17: idle expiry slides on use and removes the expired record', async () => {
    const { paths, store, setNow } = await fixture(10_000, 500);
    const created = await store.create(FIRST);
    const target = paths.sessionPath(tokenHash(created.token));
    setNow(1_400);
    expect(await store.authenticate(created.token)).not.toBeNull();
    setNow(1_899);
    expect(await store.authenticate(created.token)).not.toBeNull();
    setNow(2_399);
    expect(await store.authenticate(created.token)).toBeNull();
    await expect(readFile(target, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('INV-17: absolute expiry wins even when the session was recently used', async () => {
    const { store, setNow } = await fixture(1_000, 5_000);
    const created = await store.create(FIRST);
    setNow(1_500);
    expect(await store.authenticate(created.token)).not.toBeNull();
    setNow(2_000);
    expect(await store.authenticate(created.token)).toBeNull();
  });

  it('INV-17: logout and per-user revocation invalidate only the intended sessions', async () => {
    const { store } = await fixture();
    const first = await store.create(FIRST);
    const firstOther = await store.create(FIRST);
    const second = await store.create(SECOND);
    await store.revoke(first.token);
    expect(await store.authenticate(first.token)).toBeNull();
    expect(await store.authenticate(firstOther.token)).not.toBeNull();
    await store.revokeAllUser(FIRST.id);
    expect(await store.authenticate(firstOther.token)).toBeNull();
    expect(await store.authenticate(second.token)).not.toBeNull();
  });

  it('INV-17: promotion rotation replaces the token but preserves CSRF and absolute expiry', async () => {
    const { store, setNow } = await fixture();
    const created = await store.create(FIRST);
    const promoted: PublicUser = {
      ...FIRST,
      role: 'admin',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    setNow(1_400);
    const rotated = await store.rotate(created.token, promoted);
    expect(rotated).not.toBeNull();
    expect(rotated?.token).not.toBe(created.token);
    expect(rotated?.csrfToken).toBe(created.csrfToken);
    expect(rotated?.record.absoluteExpiresAt).toBe(created.record.absoluteExpiresAt);
    expect(rotated?.record.userRole).toBe('admin');
    expect(rotated?.record.userUpdatedAt).toBe(promoted.updatedAt);
    expect(await store.authenticate(created.token)).toBeNull();
    const current = await store.authenticate(rotated?.token ?? '');
    expect(current?.record.csrfToken).toBe(created.csrfToken);
    expect(current?.record.userRole).toBe('admin');
  });

  it('INV-17: rotation refuses a non-promotion role change and removes the stale token', async () => {
    const { store } = await fixture();
    const admin: PublicUser = { ...FIRST, role: 'admin' };
    const created = await store.create(admin);
    const demoted: PublicUser = {
      ...admin,
      role: 'user',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    expect(await store.rotate(created.token, demoted)).toBeNull();
    expect(await store.authenticate(created.token)).toBeNull();
  });

  it('INV-17: periodic cleanup removes expired and malformed disposable records', async () => {
    const { paths, store, setNow } = await fixture(1_000, 1_000);
    const expired = await store.create(FIRST);
    setNow(1_500);
    const valid = await store.create(SECOND);
    const expiredPath = paths.sessionPath(tokenHash(expired.token));
    const validPath = paths.sessionPath(tokenHash(valid.token));
    const malformedPath = paths.sessionPath('0'.repeat(64));
    await writeFile(malformedPath, '{not json', 'utf8');
    setNow(2_000);
    await store.cleanupExpired();
    await expect(readFile(expiredPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(malformedPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(validPath, 'utf8')).toContain(SECOND.id);
  });
});
