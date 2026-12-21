import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect } from 'vitest';

import { ErrorCode } from '@shared/errors';
import type { GenerationSseEvent } from '@shared/generation';

import { AppError } from '../errors/app-error';
import { PersistentGenerationManager } from '../generations/persistent-generation-manager';
import { createNullLogger, type Logger } from '../logger';
import type { CapabilityEvidenceSource } from '../providers/capabilities';
import type { ProviderConfigEntry } from '../providers/provider-config';
import { ProviderRegistry } from '../providers/registry';
import { ConversationStorage } from '../storage/conversation-storage';
import { SecondMockProvider } from './second-mock-provider';

export const PAIR_USER = '00000000-0000-0000-0000-000000000000';
export const PAIR_CONVERSATION = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
export const PAIR_OTHER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
export const PAIR_THIRD = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

export function pairUuid(value: number): string {
  return `00000000-0000-0000-0000-${value.toString(16).padStart(12, '0')}`;
}

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface ProviderPairFixtureOptions {
  cap?: number;
  defaultContextTokens?: number;
  maxOutputTokens?: number;
  discoveryTtlMs?: number;
  evidence?: CapabilityEvidenceSource;
  capabilitiesA?: ProviderConfigEntry['capabilities'];
  capabilitiesB?: ProviderConfigEntry['capabilities'];
  contextTokensA?: number;
  contextTokensB?: number;
  logger?: Logger;
}

export interface ProviderPairFixture {
  directory: string;
  storage: ConversationStorage;
  manager: PersistentGenerationManager;
  registry: ProviderRegistry;
  a: SecondMockProvider;
  b: SecondMockProvider;
  setNow(value: number): void;
  cleanup(): Promise<void>;
}

const fixtures: ProviderPairFixture[] = [];

function entry(
  id: string,
  capabilities: ProviderConfigEntry['capabilities'],
  contextTokens?: number,
): ProviderConfigEntry {
  return {
    id,
    name: `Provider ${id.toUpperCase()}`,
    kind: 'openai-compatible',
    baseUrl: `http://${id}.provider.test`,
    apiKey: `${id}-pair-secret`,
    timeoutMs: 2_000,
    capabilities,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
  };
}

export async function createProviderPairFixture(
  options: ProviderPairFixtureOptions = {},
): Promise<ProviderPairFixture> {
  const directory = await mkdtemp(path.join(tmpdir(), 'chatds-phase5-pairs-'));
  let storageId = 1;
  const storage = new ConversationStorage({
    dataDir: directory,
    localUserId: PAIR_USER,
    logger: options.logger ?? createNullLogger(),
    idFactory: () => pairUuid(storageId++),
  });
  await storage.initialize();
  await storage.createConversation({ id: PAIR_CONVERSATION });
  await storage.createConversation({ id: PAIR_OTHER });
  await storage.createConversation({ id: PAIR_THIRD });

  const a = new SecondMockProvider({ response: 'A-response' });
  a.models = [
    { id: 'shared', contextLength: 8192 },
    { id: 'a-only', contextLength: 8192 },
  ];
  const b = new SecondMockProvider({ response: 'B-response' });
  b.models = [
    { id: 'shared', contextLength: 8192 },
    { id: 'b-only', contextLength: 8192 },
  ];
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  const registry = new ProviderRegistry({
    entries: [
      entry(
        'a',
        options.capabilitiesA ?? { tools: false, requestTokenCount: false },
        options.contextTokensA,
      ),
      entry(
        'b',
        options.capabilitiesB ?? { tools: false, requestTokenCount: false },
        options.contextTokensB,
      ),
    ],
    providerFactory: (config) => (config.id === 'a' ? a : b),
    discoveryTtlMs: options.discoveryTtlMs ?? 30_000,
    defaultContextTokens: options.defaultContextTokens ?? 4_096,
    maxOutputTokens: options.maxOutputTokens ?? 32,
    evidence: options.evidence,
    now: () => now,
    logger: options.logger ?? createNullLogger(),
  });
  let managerId = 1_000;
  const manager = new PersistentGenerationManager({
    providerRegistry: registry,
    storage,
    logger: options.logger ?? createNullLogger(),
    now: () => now,
    idFactory: () => pairUuid(managerId++),
    cap: options.cap ?? 10,
    defaultContextTokens: options.defaultContextTokens ?? 4_096,
    maxOutputTokens: options.maxOutputTokens ?? 32,
    retentionMs: 3_600_000,
    housekeepingEnabled: false,
  });
  const fixture: ProviderPairFixture = {
    directory,
    storage,
    manager,
    registry,
    a,
    b,
    setNow(value) {
      now = value;
    },
    async cleanup() {
      a.onCancel?.();
      b.onCancel?.();
      await manager.closeAsync();
      registry.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
  fixtures.push(fixture);
  return fixture;
}

export async function cleanupProviderPairFixtures(): Promise<void> {
  for (const fixture of fixtures.splice(0).reverse()) await fixture.cleanup();
}

export async function terminal(
  manager: PersistentGenerationManager,
  id: string,
): Promise<GenerationSseEvent> {
  const waiter = deferred<GenerationSseEvent>();
  const observation = manager.observe(id, {
    send(event) {
      if (event.event === 'terminal') waiter.resolve(event);
    },
  });
  if (observation.terminal) return manager.terminalEvent(id);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      waiter.promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for terminal')), 2_000);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function expectAppError(
  promise: Promise<unknown>,
  code: ErrorCode,
): Promise<AppError> {
  try {
    await promise;
    expect.unreachable(`Expected ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    return error as AppError;
  }
}
