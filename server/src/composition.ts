import type { Express } from 'express';

import { createApp } from './app';
import {
  PROVIDER_DEFAULTS,
  resolveGenerationSettings,
  resolveProviderSettings,
  type AppConfig,
} from './config';
import { GenerationManager } from './generations/generation-manager';
import type { Logger } from './logger';
import { LlamaCppProvider } from './providers/llama-cpp';

export interface CompositionRoot {
  app: Express;
  manager: GenerationManager;
  provider: LlamaCppProvider | null;
}

/**
 * The single wiring path from validated configuration to a runnable app:
 * config -> provider settings -> provider -> generation manager -> Express
 * app. The entry point (index.ts) and the composition-root test both use this
 * factory so the tested wiring cannot drift from production wiring.
 */
export function createCompositionRoot(config: AppConfig, logger: Logger): CompositionRoot {
  const providerSettings = resolveProviderSettings(config);
  const generationSettings = resolveGenerationSettings(config);
  const provider = providerSettings === null ? null : new LlamaCppProvider(providerSettings);
  const manager = new GenerationManager({
    provider,
    logger,
    timeoutMs: providerSettings?.timeoutMs ?? PROVIDER_DEFAULTS.timeoutMs,
    maxOutputTokens: providerSettings?.maxOutputTokens ?? PROVIDER_DEFAULTS.maxOutputTokens,
    defaultContextTokens:
      providerSettings?.defaultContextTokens ?? PROVIDER_DEFAULTS.defaultContextTokens,
    retentionMs: generationSettings.retentionMs,
    cap: generationSettings.cap,
  });
  const app = createApp(logger, {
    generationManager: manager,
    heartbeatMs: generationSettings.heartbeatMs,
  });
  return { app, manager, provider };
}
