import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../config';
import { createNullLogger } from '../logger';
import { DataPaths } from '../storage/paths';
import { loadProviderConfig, parseProviderConfig } from './provider-config';
import { createSsrfPolicy } from './ssrf';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function paths(): Promise<DataPaths> {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase5-config-'));
  directories.push(directory);
  return new DataPaths(directory);
}

const validEntry = {
  id: 'local',
  name: 'Local',
  kind: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:8080',
  timeoutMs: 1000,
  capabilities: { tools: false },
};

describe('Phase 5 provider configuration', () => {
  it('bootstraps one secret-bearing local file only when the file is missing', async () => {
    const dataPaths = await paths();
    const first = loadConfig({
      DATA_DIR: dataPaths.dataDir,
      LLAMA_BASE_URL: 'http://127.0.0.1:8080',
      LLAMA_API_KEY: 'config-test-secret',
      PROVIDER_TIMEOUT_MS: '1234',
    });
    const bootstrapped = await loadProviderConfig(dataPaths, {
      config: first,
      policy: createSsrfPolicy(),
      logger: createNullLogger(),
    });
    expect(bootstrapped.bootstrapped).toBe(true);
    expect(bootstrapped.entries).toEqual([
      {
        ...validEntry,
        apiKey: 'config-test-secret',
        timeoutMs: 1234,
        capabilities: {
          vision: false,
          reasoning: false,
          tools: false,
          requestTokenCount: false,
        },
      },
    ]);
    const saved = await readFile(dataPaths.providersPath(), 'utf8');
    expect(saved).toContain('config-test-secret');

    const second = loadConfig({
      DATA_DIR: dataPaths.dataDir,
      LLAMA_BASE_URL: 'http://127.0.0.1:9999',
      LLAMA_API_KEY: 'replacement-secret',
    });
    const authoritative = await loadProviderConfig(dataPaths, {
      config: second,
      policy: createSsrfPolicy(),
      logger: createNullLogger(),
    });
    expect(authoritative.bootstrapped).toBe(false);
    expect(authoritative.entries[0]?.baseUrl).toBe('http://127.0.0.1:8080');
    expect(authoritative.entries[0]?.apiKey).toBe('config-test-secret');
  });

  it('writes an authoritative empty file when no legacy provider is configured', async () => {
    const dataPaths = await paths();
    const result = await loadProviderConfig(dataPaths, {
      config: loadConfig({ DATA_DIR: dataPaths.dataDir }),
      policy: createSsrfPolicy(),
      logger: createNullLogger(),
    });
    expect(result.entries).toEqual([]);
    expect(JSON.parse(await readFile(dataPaths.providersPath(), 'utf8'))).toEqual([]);
  });

  it('disables invalid, duplicate, and SSRF-rejected entries without losing valid entries', () => {
    const result = parseProviderConfig(
      JSON.stringify([
        validEntry,
        { ...validEntry, id: 'missing-timeout', timeoutMs: undefined },
        { ...validEntry, id: 'duplicate', baseUrl: 'ftp://127.0.0.1' },
        validEntry,
        { ...validEntry, id: 'metadata', baseUrl: 'http://169.254.169.254' },
      ]),
      createSsrfPolicy(),
      createNullLogger(),
    );
    expect(result.entries.map((entry) => entry.id)).toEqual(['local']);
    expect(result.disabled).toEqual([
      { id: 'missing-timeout', name: 'Local', reason: 'invalid' },
      { id: 'duplicate', name: 'Local', reason: 'endpoint-not-allowed' },
      { id: 'local', name: 'Local', reason: 'duplicate' },
      { id: 'metadata', name: 'Local', reason: 'endpoint-not-allowed' },
    ]);
  });

  it('does not perform discovery or require a reachable provider at config load', () => {
    const result = parseProviderConfig(
      JSON.stringify([{ ...validEntry, baseUrl: 'http://127.0.0.1:9' }]),
      createSsrfPolicy(),
      createNullLogger(),
    );
    expect(result.entries).toHaveLength(1);
    expect(result.disabled).toEqual([]);
  });

  it('never falls back to the environment for an existing malformed or empty file', async () => {
    for (const source of ['not json', '[]']) {
      const dataPaths = await paths();
      await mkdir(dataPaths.systemDirectory(), { recursive: true });
      await writeFile(dataPaths.providersPath(), source, { mode: 0o600 });
      const result = await loadProviderConfig(dataPaths, {
        config: loadConfig({
          DATA_DIR: dataPaths.dataDir,
          LLAMA_BASE_URL: 'http://127.0.0.1:8080',
        }),
        policy: createSsrfPolicy(),
        logger: createNullLogger(),
      });
      expect(result.bootstrapped).toBe(false);
      expect(result.entries).toEqual([]);
    }
  });
});
