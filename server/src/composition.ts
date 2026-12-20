import type { Express } from 'express';

import { createApp } from './app';
import { ConversationIndex } from './conversations/conversation-index';
import {
  PROVIDER_DEFAULTS,
  resolveGenerationSettings,
  resolveLocalUserId,
  resolveProviderSettings,
  type AppConfig,
} from './config';
import { GenerationManager } from './generations/generation-manager';
import type { Logger } from './logger';
import { LlamaCppProvider } from './providers/llama-cpp';
import { ConversationStorage } from './storage/conversation-storage';

export interface CompositionRoot {
  app: Express;
  manager: GenerationManager;
  provider: LlamaCppProvider | null;
  storage: ConversationStorage;
  conversations: ConversationIndex;
  /** Lazy so constructing a legacy/test root has no filesystem side effects. */
  readonly ready: Promise<void>;
}

/**
 * The single wiring path from validated configuration to a runnable app.
 * Phase 3 adds canonical storage and its derived index without changing the
 * Phase 2 provider interface or claiming Phase 6 durability.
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
  const storage = new ConversationStorage({
    dataDir: config.DATA_DIR,
    localUserId: resolveLocalUserId(config),
    logger,
  });
  const conversations = new ConversationIndex(storage, { logger });
  storage.setIndexInvalidator((id) => conversations.invalidate(id));
  const app = createApp(logger, {
    generationManager: manager,
    heartbeatMs: generationSettings.heartbeatMs,
    conversationStorage: storage,
    conversationIndex: conversations,
  });
  let readyPromise: Promise<void> | null = null;
  return {
    app,
    manager,
    provider,
    storage,
    conversations,
    get ready() {
      readyPromise ??= Promise.all([storage.initialize(), conversations.initialize()]).then(
        () => undefined,
      );
      return readyPromise;
    },
  };
}
