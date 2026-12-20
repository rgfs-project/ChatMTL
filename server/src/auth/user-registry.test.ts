import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { ErrorCode } from '@shared/errors';

import { AppError } from '../errors/app-error';
import { createNullLogger } from '../logger';
import { DataPaths } from '../storage/paths';
import { Argon2PasswordHasher, UserRegistry, type PasswordHasher } from './user-registry';

const LOCAL_USER = '00000000-0000-0000-0000-000000000000';
const LEGACY_CONVERSATION = '11111111-1111-1111-1111-111111111111';
const projectRoot = fileURLToPath(new URL('../../..', import.meta.url));
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function dataDir(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase4-users-'));
  directories.push(directory);
  return directory;
}

class TestHasher implements PasswordHasher {
  async hash(password: string): Promise<string> {
    return `test$${createHash('sha256').update(password).digest('hex')}`;
  }

  async verify(passwordHash: string, password: string): Promise<boolean> {
    return passwordHash === (await this.hash(password));
  }
}

function registry(directory: string, hasher: PasswordHasher = new TestHasher()): UserRegistry {
  return new UserRegistry({
    paths: new DataPaths(directory),
    logger: createNullLogger(),
    passwordHasher: hasher,
  });
}

async function makeLegacyData(directory: string): Promise<string> {
  const chats = path.join(directory, LOCAL_USER, 'chats');
  await mkdir(chats, { recursive: true });
  const canonical = path.join(chats, `${LEGACY_CONVERSATION}.md`);
  await writeFile(canonical, 'legacy canonical sentinel\n', 'utf8');
  return canonical;
}

function runCli(directory: string, args: readonly string[], password = 'stdin-secret') {
  return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/user-create.ts', ...args], {
    cwd: projectRoot,
    env: {
      ...process.env,
      DATA_DIR: directory,
      LOCAL_USER_ID: LOCAL_USER,
      LOG_LEVEL: 'error',
    },
    input: `${password}\n`,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('canonical user accounts', () => {
  it('INV-03: uses actual Argon2id and never exposes passwordHash in public DTOs', async () => {
    const directory = await dataDir();
    const users = new UserRegistry({
      paths: new DataPaths(directory),
      logger: createNullLogger(),
      passwordHasher: new Argon2PasswordHasher(),
    });
    const created = await users.createUser({ username: 'Alice', password: 'correct horse' });
    expect(created.username).toBe('alice');
    expect(created).not.toHaveProperty('passwordHash');
    expect(JSON.stringify(created)).not.toContain('correct horse');

    const canonical = JSON.parse(
      await readFile(path.join(directory, created.id, 'user.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(Object.keys(canonical).sort()).toEqual([
      'createdAt',
      'id',
      'passwordHash',
      'role',
      'status',
      'updatedAt',
      'username',
    ]);
    expect(canonical.passwordHash).toMatch(/^\$argon2id\$/);
    expect(canonical.passwordHash).not.toContain('correct horse');
    expect(await users.authenticate('ALICE', 'correct horse')).toMatchObject({ id: created.id });
    expect(await users.authenticate('alice', 'wrong')).toBeNull();

    const indexPath = path.join(directory, '_system', 'users.index.json');
    expect(JSON.parse(await readFile(indexPath, 'utf8'))).toEqual({ alice: created.id });
    await rm(indexPath);
    expect(await users.authenticate('alice', 'correct horse')).toMatchObject({ id: created.id });
    expect(JSON.parse(await readFile(indexPath, 'utf8'))).toEqual({ alice: created.id });
  });

  it('INV-14: validates and canonicalizes usernames before lookup', async () => {
    const users = registry(await dataDir());
    for (const username of ['ab', 'a'.repeat(33), 'bad name', 'slash/name', '']) {
      await expect(users.createUser({ username, password: 'x' })).rejects.toMatchObject({
        code: ErrorCode.VALIDATION,
      });
    }
    const created = await users.createUser({ username: 'Case.Sensitive-Name', password: 'x' });
    expect(created.username).toBe('case.sensitive-name');
    expect(await users.authenticate('CASE.SENSITIVE-NAME', 'x')).toMatchObject({
      id: created.id,
    });
  });

  it('INV-15: concurrent case-insensitive registration has exactly one winner', async () => {
    const directory = await dataDir();
    const first = registry(directory);
    const second = registry(directory);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        (index % 2 === 0 ? first : second).createUser({
          username: index % 4 < 2 ? 'UniqueUser' : 'uniqueuser',
          password: 'x',
        }),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of results.filter((result) => result.status === 'rejected')) {
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(AppError);
      expect((result as PromiseRejectedResult).reason).toMatchObject({ code: ErrorCode.CONFLICT });
    }
    expect(await first.listPublicUsers()).toHaveLength(1);
    const winner = results.find((result) => result.status === 'fulfilled');
    if (winner?.status !== 'fulfilled') throw new Error('Missing registration winner');
    for (const instance of [first, second]) {
      expect((await instance.authenticate('UNIQUEUSER', 'x'))?.id).toBe(winner.value.id);
    }
  });
});

describe('user:create CLI', () => {
  it('INV-14: default creation leaves Phase 3 data untouched and unowned', async () => {
    const directory = await dataDir();
    const canonical = await makeLegacyData(directory);
    const result = runCli(directory, ['--username', 'newuser'], 'default-stdin-secret');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('default-stdin-secret');
    expect(result.stdout).not.toContain('passwordHash');
    const output = JSON.parse(result.stdout) as { user: { id: string; username: string } };
    expect(output.user.id).not.toBe(LOCAL_USER);
    expect(output.user.username).toBe('newuser');
    expect(await readFile(canonical, 'utf8')).toBe('legacy canonical sentinel\n');
    await expect(
      readFile(path.join(directory, LOCAL_USER, 'user.json'), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      JSON.parse(await readFile(path.join(directory, '_system', 'users.index.json'), 'utf8')),
    ).toEqual({
      newuser: output.user.id,
    });
  });

  it('INV-14: --adopt-local-data adopts the explicit local id without moving content', async () => {
    const directory = await dataDir();
    const canonical = await makeLegacyData(directory);
    const result = runCli(
      directory,
      ['--username', 'owner', '--admin', '--adopt-local-data'],
      'adoption-stdin-secret',
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('adoption-stdin-secret');
    const output = JSON.parse(result.stdout) as {
      user: { id: string; role: string; username: string };
    };
    expect(output.user).toMatchObject({ id: LOCAL_USER, role: 'admin', username: 'owner' });
    expect(await readFile(canonical, 'utf8')).toBe('legacy canonical sentinel\n');
    const record = JSON.parse(
      await readFile(path.join(directory, LOCAL_USER, 'user.json'), 'utf8'),
    ) as { id: string; passwordHash: string };
    expect(record.id).toBe(LOCAL_USER);
    expect(record.passwordHash).toMatch(/^\$argon2id\$/);
  });

  it('INV-03: rejects password argv without echoing it or creating an account', async () => {
    const directory = await dataDir();
    const result = runCli(directory, ['--username', 'newuser', '--password', 'argv-must-not-work']);
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain('argv-must-not-work');
    expect(result.stdout).not.toContain('argv-must-not-work');
    expect(await registry(directory).listPublicUsers()).toEqual([]);
  });
});
