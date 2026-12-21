import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';

import { z } from 'zod';

import { isCanonicalUuid } from '@shared/conversation';

export const DEFAULT_LOCAL_USER_ID = '00000000-0000-0000-0000-000000000000';

/** Defaults are applied by the resolvers below, including when no provider is configured. */
export const PROVIDER_DEFAULTS = {
  timeoutMs: 120_000,
  defaultContextTokens: 4_096,
  maxOutputTokens: 2_048,
  discoveryTtlMs: 30_000,
} as const;

export const GENERATION_DEFAULTS = {
  retentionMs: 3_600_000,
  cap: 100,
  heartbeatMs: 15_000,
} as const;

export const AUTH_DEFAULTS = {
  registrationMode: 'closed',
  sessionAbsoluteTtlMs: 604_800_000,
  sessionIdleTtlMs: 86_400_000,
} as const;

function validBaseUrl(value: string): boolean {
  if (value.trim() !== value) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === ''
    );
  } catch {
    return false;
  }
}

/**
 * Node clamps setTimeout delays above 2^31-1 ms to 1 ms (TimeoutOverflowWarning),
 * which would turn a long timeout into an immediate one. Timer-backed settings
 * are rejected above this boundary instead of being scheduled incorrectly.
 */
export const MAX_TIMER_MS = 2_147_483_647;

const optionalPositiveInt = z.coerce.number().int().positive();
const optionalNonNegativeInt = z.coerce.number().int().nonnegative();
const optionalTimerMs = optionalPositiveInt.max(MAX_TIMER_MS);
const optionalRetentionMs = optionalNonNegativeInt.max(MAX_TIMER_MS);

/**
 * Environment configuration (phase-01 + phase-02).
 *
 * Phase 2 variables are optional so a health-only/dev server can still boot
 * without a provider. Once LLAMA_BASE_URL is set, resolveProviderSettings()
 * supplies the documented defaults. Empty strings are treated as unset.
 */
const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  DATA_DIR: z.string().min(1).default('./data'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  LOCAL_USER_ID: z
    .string()
    .refine(isCanonicalUuid, 'must be a canonical lowercase UUID')
    .optional(),
  LLAMA_BASE_URL: z
    .string()
    .refine(validBaseUrl, 'must be a valid HTTP(S) URL without credentials, query, or fragment')
    .optional(),
  LLAMA_API_KEY: z.string().min(1).optional(),
  PROVIDER_TIMEOUT_MS: optionalTimerMs.optional(),
  PROVIDER_DISCOVERY_TTL_MS: optionalTimerMs.optional(),
  ALLOW_PRIVATE_PROVIDER_HOSTS: z
    .enum(['true', 'false', '1', '0'])
    .transform((value) => value === 'true' || value === '1')
    .optional(),
  PROVIDER_HOST_ALLOWLIST: z.string().max(4_096).optional(),
  DEFAULT_CONTEXT_TOKENS: optionalPositiveInt.optional(),
  MAX_OUTPUT_TOKENS: optionalPositiveInt.optional(),
  GENERATION_TTL_MS: optionalRetentionMs.optional(),
  GENERATION_CAP: optionalPositiveInt.optional(),
  SSE_HEARTBEAT_MS: optionalPositiveInt.max(15_000).optional(),
  GENERATION_WAL_MAX_BYTES: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  GENERATION_CHECKPOINT_MS: optionalTimerMs.optional(),
  SSE_REPLAY_EVENTS: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  REGISTRATION_MODE: z.enum(['closed', 'open']).optional(),
  SESSION_ABSOLUTE_TTL: optionalTimerMs.optional(),
  SESSION_IDLE_TTL: optionalTimerMs.optional(),
});

export type AppConfig = z.infer<typeof EnvSchema>;

export interface ProviderSettings {
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
  defaultContextTokens: number;
  maxOutputTokens: number;
}

export interface ProviderSecuritySettings {
  allowPrivateProviderHosts: boolean;
  providerHostAllowlist: string | undefined;
  discoveryTtlMs: number;
}

export interface GenerationSettings {
  retentionMs: number;
  cap: number;
  heartbeatMs: number;
}

export const PHASE6_GENERATION_DEFAULTS = {
  walMaxBytes: 64 * 1024 * 1024,
  checkpointMs: 1000,
  replayEvents: 2000,
} as const;

export interface Phase6GenerationSettings {
  walMaxBytes: number;
  checkpointMs: number;
  replayEvents: number;
}

export function resolvePhase6GenerationSettings(config: AppConfig): Phase6GenerationSettings {
  return {
    walMaxBytes: config.GENERATION_WAL_MAX_BYTES ?? PHASE6_GENERATION_DEFAULTS.walMaxBytes,
    checkpointMs: config.GENERATION_CHECKPOINT_MS ?? PHASE6_GENERATION_DEFAULTS.checkpointMs,
    replayEvents: config.SSE_REPLAY_EVENTS ?? PHASE6_GENERATION_DEFAULTS.replayEvents,
  };
}

export interface AuthSettings {
  registrationMode: 'closed' | 'open';
  sessionAbsoluteTtlMs: number;
  sessionIdleTtlMs: number;
  secureCookie: boolean;
}

export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`Invalid configuration:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Loads .env into process.env when the file exists, using Node's native
 * support (no dependency). Existing environment variables take precedence.
 * A present-but-unreadable file is a startup error, not something to ignore.
 */
export function loadDotEnvFile(path = '.env'): boolean {
  if (!existsSync(path)) {
    return false;
  }
  try {
    loadEnvFile(path);
    return true;
  } catch (error) {
    throw new ConfigError([
      `.env could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
}

/**
 * Validates the environment and returns the typed config. Empty strings are
 * treated as unset so defaults apply. Throws ConfigError listing every
 * problem found. Phase 1's four-key result remains unchanged when no Phase 2
 * variables are present; provider defaults are resolved separately.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '',
    ),
  );

  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }
  return parsed.data;
}

/** Returns null when generation is not configured; never exposes the API key in logs. */
export function resolveProviderSettings(config: AppConfig): ProviderSettings | null {
  if (config.LLAMA_BASE_URL === undefined) {
    return null;
  }
  return {
    baseUrl: config.LLAMA_BASE_URL,
    apiKey: config.LLAMA_API_KEY,
    timeoutMs: config.PROVIDER_TIMEOUT_MS ?? PROVIDER_DEFAULTS.timeoutMs,
    defaultContextTokens: config.DEFAULT_CONTEXT_TOKENS ?? PROVIDER_DEFAULTS.defaultContextTokens,
    maxOutputTokens: config.MAX_OUTPUT_TOKENS ?? PROVIDER_DEFAULTS.maxOutputTokens,
  };
}

export function resolveProviderSecuritySettings(config: AppConfig): ProviderSecuritySettings {
  return {
    allowPrivateProviderHosts: config.ALLOW_PRIVATE_PROVIDER_HOSTS ?? true,
    providerHostAllowlist: config.PROVIDER_HOST_ALLOWLIST,
    discoveryTtlMs: config.PROVIDER_DISCOVERY_TTL_MS ?? PROVIDER_DEFAULTS.discoveryTtlMs,
  };
}

export function resolveGenerationSettings(config: AppConfig): GenerationSettings {
  return {
    retentionMs: config.GENERATION_TTL_MS ?? GENERATION_DEFAULTS.retentionMs,
    cap: config.GENERATION_CAP ?? GENERATION_DEFAULTS.cap,
    heartbeatMs: config.SSE_HEARTBEAT_MS ?? GENERATION_DEFAULTS.heartbeatMs,
  };
}

export function resolveAuthSettings(config: AppConfig): AuthSettings {
  return {
    registrationMode: config.REGISTRATION_MODE ?? AUTH_DEFAULTS.registrationMode,
    sessionAbsoluteTtlMs: config.SESSION_ABSOLUTE_TTL ?? AUTH_DEFAULTS.sessionAbsoluteTtlMs,
    sessionIdleTtlMs: config.SESSION_IDLE_TTL ?? AUTH_DEFAULTS.sessionIdleTtlMs,
    secureCookie: config.NODE_ENV === 'production',
  };
}

/** Only the explicit Phase 3 adoption CLI uses this legacy directory id. */
export function resolveLocalUserId(config: AppConfig): string {
  return config.LOCAL_USER_ID ?? DEFAULT_LOCAL_USER_ID;
}
