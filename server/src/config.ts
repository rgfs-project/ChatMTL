import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';

import { z } from 'zod';

/**
 * Environment configuration (phase-01).
 *
 * One module validates the environment exactly once at boot and fails fast
 * with a clear message. Later phases add their variables to EnvSchema and
 * .env.example; nothing reads process.env directly anywhere else.
 */
const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  DATA_DIR: z.string().min(1).default('./data'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export type AppConfig = z.infer<typeof EnvSchema>;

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
 * problem found.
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
