import { chmod, mkdir, readFile } from 'node:fs/promises';

import { z } from 'zod';

import { ErrorCode } from '@shared/errors';

import { MAX_TIMER_MS, PROVIDER_DEFAULTS, type AppConfig } from '../config';
import type { Logger } from '../logger';
import { atomicWriteFile } from '../storage/atomic';
import type { DataPaths } from '../storage/paths';
import { ProviderError } from './errors';
import { validateProviderBaseUrl, type SsrfPolicy } from './ssrf';

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

const safeText = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine((value) => value.trim() === value && value.trim().length > 0, 'must not be blank')
    .refine((value) => !hasControlCharacters(value), 'must not contain control characters');

export const providerConfigEntrySchema = z.strictObject({
  id: safeText(128),
  name: safeText(256),
  kind: z.literal('openai-compatible'),
  baseUrl: z.string().min(1).max(4_096),
  apiKey: z.string().min(1).max(4_096).optional(),
  timeoutMs: z.number().int().positive().max(MAX_TIMER_MS),
  capabilities: z.strictObject({
    vision: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    tools: z.boolean().optional(),
    requestTokenCount: z.boolean().optional(),
  }),
  contextTokens: z.number().int().positive().safe().optional(),
});

export type ProviderConfigEntry = z.infer<typeof providerConfigEntrySchema>;

export interface DisabledProviderEntry {
  id?: string;
  name?: string;
  reason: 'invalid' | 'endpoint-not-allowed' | 'duplicate';
}

export interface ProviderConfigResult {
  entries: ProviderConfigEntry[];
  disabled: DisabledProviderEntry[];
  bootstrapped: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeLabel(value: unknown, maximum: number): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximum &&
    value.trim() === value &&
    !hasControlCharacters(value)
    ? value
    : undefined;
}

function rawEntries(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (isRecord(value) && Object.keys(value).length === 1 && Array.isArray(value.providers)) {
    return value.providers;
  }
  return null;
}

/** Parse and validate every entry independently; bad entries never abort startup. */
export function parseProviderConfig(
  source: string,
  policy: SsrfPolicy,
  logger?: Logger,
): ProviderConfigResult {
  let json: unknown;
  try {
    json = JSON.parse(source) as unknown;
  } catch {
    logger?.error('provider configuration is malformed; all entries are disabled');
    return { entries: [], disabled: [], bootstrapped: false };
  }
  const raw = rawEntries(json);
  if (raw === null) {
    logger?.error('provider configuration has an invalid top-level shape');
    return { entries: [], disabled: [], bootstrapped: false };
  }

  const entries: ProviderConfigEntry[] = [];
  const disabled: DisabledProviderEntry[] = [];
  const claimedIds = new Set<string>();
  for (const value of raw) {
    const id = isRecord(value) ? safeLabel(value.id, 128) : undefined;
    const name = isRecord(value) ? safeLabel(value.name, 256) : undefined;
    if (id !== undefined) {
      if (claimedIds.has(id)) {
        disabled.push({
          ...(id !== undefined ? { id } : {}),
          ...(name !== undefined ? { name } : {}),
          reason: 'duplicate',
        });
        logger?.warn('duplicate provider entry disabled', { providerId: id });
        continue;
      }
      claimedIds.add(id);
    }
    const parsed = providerConfigEntrySchema.safeParse(value);
    if (!parsed.success) {
      disabled.push({
        ...(id !== undefined ? { id } : {}),
        ...(name !== undefined ? { name } : {}),
        reason: 'invalid',
      });
      logger?.warn('invalid provider entry disabled', { providerId: id ?? 'unknown' });
      continue;
    }
    try {
      validateProviderBaseUrl(parsed.data.baseUrl, policy);
    } catch (error) {
      const endpointBlocked =
        error instanceof ProviderError && error.code === ErrorCode.ENDPOINT_NOT_ALLOWED;
      disabled.push({
        id: parsed.data.id,
        name: parsed.data.name,
        reason: endpointBlocked ? 'endpoint-not-allowed' : 'invalid',
      });
      logger?.warn('provider endpoint rejected; entry disabled', { providerId: parsed.data.id });
      continue;
    }
    entries.push(parsed.data);
  }
  return { entries, disabled, bootstrapped: false };
}

export interface LoadProviderConfigOptions {
  config: AppConfig;
  policy: SsrfPolicy;
  logger?: Logger;
}

/** Load the authoritative file, or atomically bootstrap the Phase 2 local entry. */
export async function loadProviderConfig(
  paths: DataPaths,
  options: LoadProviderConfigOptions,
): Promise<ProviderConfigResult> {
  const target = paths.providersPath();
  let source: string;
  try {
    source = await readFile(target, 'utf8');
    try {
      await chmod(target, 0o600);
    } catch {
      options.logger?.warn('provider configuration permissions could not be tightened');
    }
    return parseProviderConfig(source, options.policy, options.logger);
  } catch (error) {
    if ((error as { code?: unknown })?.code !== 'ENOENT') {
      // An existing but unreadable authoritative file must not cause a silent
      // fallback to environment configuration.
      options.logger?.error('provider configuration could not be read; entries are disabled');
      return { entries: [], disabled: [], bootstrapped: false };
    }
  }

  const local: ProviderConfigEntry | null =
    options.config.LLAMA_BASE_URL === undefined
      ? null
      : {
          id: 'local',
          name: 'Local',
          kind: 'openai-compatible',
          baseUrl: options.config.LLAMA_BASE_URL,
          ...(options.config.LLAMA_API_KEY !== undefined
            ? { apiKey: options.config.LLAMA_API_KEY }
            : {}),
          timeoutMs: options.config.PROVIDER_TIMEOUT_MS ?? PROVIDER_DEFAULTS.timeoutMs,
          capabilities: {
            vision: false,
            reasoning: false,
            tools: false,
            requestTokenCount: false,
          },
          // DEFAULT_CONTEXT_TOKENS is a fallback, not verified model evidence.
        };
  const entries = local === null ? [] : [local];
  source = `${JSON.stringify(entries, null, 2)}\n`;
  await mkdir(paths.systemDirectory(), { recursive: true, mode: 0o700 });
  await atomicWriteFile(paths, target, source);
  const result = parseProviderConfig(source, options.policy, options.logger);
  return { ...result, bootstrapped: true };
}
