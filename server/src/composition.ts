import type { Express } from 'express';

import { AuthService } from './auth/auth-service';
import { SessionStore } from './auth/session-store';
import { isPromotion, UserRegistry } from './auth/user-registry';
import { createApp } from './app';
import { MultiUserConversationService } from './conversations/multiuser-conversation-service';
import {
  PROVIDER_DEFAULTS,
  resolveAuthSettings,
  resolveGenerationSettings,
  resolveProviderSettings,
  type AppConfig,
} from './config';
import { MultiUserGenerationService } from './generations/multiuser-generation-service';
import type { Logger } from './logger';
import { LlamaCppProvider } from './providers/llama-cpp';
import { DataPaths } from './storage/paths';

export interface CompositionRoot {
  app: Express;
  manager: MultiUserGenerationService;
  provider: LlamaCppProvider | null;
  storage: MultiUserConversationService;
  conversations: MultiUserConversationService;
  users: UserRegistry;
  sessions: SessionStore;
  auth: AuthService;
  /** Lazy so constructing a root has no filesystem side effects. */
  readonly ready: Promise<void>;
  close(): Promise<void>;
}

/** Single production wiring path: config → accounts/sessions → isolated services → app. */
export function createCompositionRoot(config: AppConfig, logger: Logger): CompositionRoot {
  const providerSettings = resolveProviderSettings(config);
  const generationSettings = resolveGenerationSettings(config);
  const authSettings = resolveAuthSettings(config);
  const provider = providerSettings === null ? null : new LlamaCppProvider(providerSettings);
  const paths = new DataPaths(config.DATA_DIR);
  const users = new UserRegistry({ paths, logger });
  const sessions = new SessionStore({
    paths,
    absoluteTtlMs: authSettings.sessionAbsoluteTtlMs,
    idleTtlMs: authSettings.sessionIdleTtlMs,
    logger,
  });
  const conversations = new MultiUserConversationService({ paths, users, logger });
  const manager = new MultiUserGenerationService({
    conversations,
    provider,
    logger,
    timeoutMs: providerSettings?.timeoutMs ?? PROVIDER_DEFAULTS.timeoutMs,
    maxOutputTokens: providerSettings?.maxOutputTokens ?? PROVIDER_DEFAULTS.maxOutputTokens,
    defaultContextTokens:
      providerSettings?.defaultContextTokens ?? PROVIDER_DEFAULTS.defaultContextTokens,
    retentionMs: generationSettings.retentionMs,
    cap: generationSettings.cap,
  });
  users.setPrivilegeChangeHandler(async (change) => {
    if (!isPromotion(change)) await sessions.revokeAllUser(change.current.id);
    if (change.current.status === 'disabled') await manager.cancelUser(change.current.id);
  });
  const auth = new AuthService({
    users,
    sessions,
    registrationMode: authSettings.registrationMode,
    secureCookie: authSettings.secureCookie,
  });
  const app = createApp(logger, {
    generationManager: manager,
    heartbeatMs: generationSettings.heartbeatMs,
    conversationService: conversations,
    authService: auth,
  });
  let readyPromise: Promise<void> | null = null;
  let closePromise: Promise<void> | null = null;
  return {
    app,
    manager,
    provider,
    storage: conversations,
    conversations,
    users,
    sessions,
    auth,
    get ready() {
      readyPromise ??= (async () => {
        await users.initialize();
        await conversations.initialize();
        await sessions.initialize();
        await manager.initialize();
      })();
      return readyPromise;
    },
    close() {
      closePromise ??= (async () => {
        await manager.closeAsync();
        auth.close();
      })();
      return closePromise;
    },
  };
}
