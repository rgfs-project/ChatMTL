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
  resolvePhase6GenerationSettings,
  resolveProviderSecuritySettings,
  resolveProviderSettings,
  type AppConfig,
} from './config';
import { MultiUserGenerationService } from './generations/multiuser-generation-service';
import type { Logger } from './logger';
import { LlamaCppProvider } from './providers/llama-cpp';
import { ProviderRegistry } from './providers/registry';
import { createSsrfPolicy } from './providers/ssrf';
import { DataPaths } from './storage/paths';

export interface CompositionRoot {
  app: Express;
  manager: MultiUserGenerationService;
  /** Legacy local adapter view; pair-aware execution uses providers. */
  readonly provider: LlamaCppProvider | null;
  readonly providers: ProviderRegistry;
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
  const providerSecurity = resolveProviderSecuritySettings(config);
  const generationSettings = resolveGenerationSettings(config);
  const phase6Settings = resolvePhase6GenerationSettings(config);
  const authSettings = resolveAuthSettings(config);
  const paths = new DataPaths(config.DATA_DIR);
  const policy = createSsrfPolicy({
    allowPrivate: providerSecurity.allowPrivateProviderHosts,
    allowlist: providerSecurity.providerHostAllowlist,
  });
  const defaultContextTokens =
    providerSettings?.defaultContextTokens ?? PROVIDER_DEFAULTS.defaultContextTokens;
  const maxOutputTokens = providerSettings?.maxOutputTokens ?? PROVIDER_DEFAULTS.maxOutputTokens;
  const providers = new ProviderRegistry({
    paths,
    config,
    logger,
    policy,
    discoveryTtlMs: providerSecurity.discoveryTtlMs,
    defaultContextTokens,
    maxOutputTokens,
  });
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
    providerRegistry: providers,
    logger,
    timeoutMs: providerSettings?.timeoutMs ?? PROVIDER_DEFAULTS.timeoutMs,
    maxOutputTokens,
    defaultContextTokens,
    retentionMs: generationSettings.retentionMs,
    cap: generationSettings.cap,
    durable: true,
    walMaxBytes: phase6Settings.walMaxBytes,
    checkpointMs: phase6Settings.checkpointMs,
    replayEvents: phase6Settings.replayEvents,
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
    providerRegistry: providers,
    heartbeatMs: generationSettings.heartbeatMs,
    conversationService: conversations,
    authService: auth,
  });
  let readyPromise: Promise<void> | null = null;
  let closePromise: Promise<void> | null = null;
  return {
    app,
    manager,
    get provider() {
      const local = providers.getProviderSync('local');
      return local instanceof LlamaCppProvider ? local : null;
    },
    providers,
    storage: conversations,
    conversations,
    users,
    sessions,
    auth,
    get ready() {
      readyPromise ??= (async () => {
        await providers.initialize();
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
        providers.close();
        auth.close();
      })();
      return closePromise;
    },
  };
}
