import { ErrorCode } from '@shared/errors';
import type {
  ModelInfo,
  ProviderCapabilities,
  ProviderCapabilitySources,
  ProviderInfo,
  ProviderModelGroup,
  ProviderStatus,
} from '@shared/generation';

import { MAX_TIMER_MS, PROVIDER_DEFAULTS, type AppConfig } from '../config';
import { AppError } from '../errors/app-error';
import type { Logger } from '../logger';
import type { DataPaths } from '../storage/paths';
import {
  PHASE5_CAPABILITY_EVIDENCE,
  resolveProviderCapabilities,
  type CapabilityEvidenceSource,
  type ResolvedProviderCapabilities,
} from './capabilities';
import type { ExactBodyTokenCounter } from './counting';
import { ProviderError, providerErrorToAppError } from './errors';
import { LlamaCppProvider } from './llama-cpp';
import {
  loadProviderConfig,
  type DisabledProviderEntry,
  type ProviderConfigEntry,
} from './provider-config';
import { DEFAULT_SSRF_POLICY, type ProviderDnsResolver, type SsrfPolicy } from './ssrf';
import type { Provider } from './types';

export interface ProviderFactoryOptions {
  defaultContextTokens: number;
  maxOutputTokens: number;
  policy: SsrfPolicy;
  resolveDns?: ProviderDnsResolver;
  fetchImpl?: typeof fetch;
}

export interface ProviderRegistryOptions {
  paths?: DataPaths;
  config?: AppConfig;
  /** Deterministic embedding/test option; production loads paths.providersPath(). */
  entries?: readonly ProviderConfigEntry[];
  disabled?: readonly DisabledProviderEntry[];
  policy?: SsrfPolicy;
  logger?: Logger;
  discoveryTtlMs?: number;
  defaultContextTokens?: number;
  maxOutputTokens?: number;
  now?: () => number;
  evidence?: CapabilityEvidenceSource;
  resolveDns?: ProviderDnsResolver;
  fetchImpl?: typeof fetch;
  providerFactory?: (entry: ProviderConfigEntry, options: ProviderFactoryOptions) => Provider;
}

interface DiscoveryCache {
  lastGood: ModelInfo[] | null;
  lastSuccessAt: number | null;
  expiresAt: number | null;
  /** Set by every failed refresh, even when the previous TTL has not elapsed. */
  stale: boolean;
  refresh: Promise<void> | null;
  lastError: AppError | null;
}

interface RegisteredProvider {
  id: string;
  name: string;
  config: ProviderConfigEntry | null;
  provider: Provider | null;
  disabledReason: DisabledProviderEntry['reason'] | 'factory' | null;
  cache: DiscoveryCache;
}

export interface ValidatedProviderModel {
  providerId: string;
  modelId: string;
  provider: Provider;
  model: ModelInfo;
  timeoutMs: number;
  contextTokens: number;
  capabilities: ProviderCapabilities;
  capabilitySources: ProviderCapabilitySources;
  countRequestTokens: ExactBodyTokenCounter;
  exactBodyCounterEnabled: boolean;
}

function emptyCache(): DiscoveryCache {
  return {
    lastGood: null,
    lastSuccessAt: null,
    expiresAt: null,
    stale: false,
    refresh: null,
    lastError: null,
  };
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

/** Validate and strip every upstream model shape at the registry trust boundary. */
export function normalizeDiscoveredModels(value: unknown): ModelInfo[] {
  if (!Array.isArray(value)) throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  const models: ModelInfo[] = [];
  const ids = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      throw new ProviderError(ErrorCode.PROVIDER_ERROR);
    }
    const record = candidate as Record<string, unknown>;
    if (
      typeof record.id !== 'string' ||
      record.id.length === 0 ||
      record.id.length > 256 ||
      hasControlCharacters(record.id) ||
      ids.has(record.id)
    ) {
      throw new ProviderError(ErrorCode.PROVIDER_ERROR);
    }
    if (
      record.contextLength !== undefined &&
      (typeof record.contextLength !== 'number' ||
        !Number.isSafeInteger(record.contextLength) ||
        record.contextLength <= 0)
    ) {
      throw new ProviderError(ErrorCode.PROVIDER_ERROR);
    }
    ids.add(record.id);
    models.push(
      record.contextLength === undefined
        ? { id: record.id }
        : { id: record.id, contextLength: record.contextLength },
    );
  }
  return models;
}

function asAppError(error: unknown): AppError {
  return error instanceof AppError ? error : providerErrorToAppError(error);
}

/** Shared production registry; conversations and owner-scoped managers reference it. */
export class ProviderRegistry {
  private readonly options: ProviderRegistryOptions;
  private readonly policy: SsrfPolicy;
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly discoveryTtlMs: number;
  private readonly defaultContextTokens: number;
  private readonly maxOutputTokens: number;
  private readonly records = new Map<string, RegisteredProvider>();
  private initialization: Promise<void> | null = null;
  private closed = false;

  constructor(options: ProviderRegistryOptions = {}) {
    this.options = options;
    this.policy = options.policy ?? DEFAULT_SSRF_POLICY;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.discoveryTtlMs = options.discoveryTtlMs ?? PROVIDER_DEFAULTS.discoveryTtlMs;
    this.defaultContextTokens =
      options.defaultContextTokens ?? PROVIDER_DEFAULTS.defaultContextTokens;
    this.maxOutputTokens = options.maxOutputTokens ?? PROVIDER_DEFAULTS.maxOutputTokens;
    if (
      !Number.isSafeInteger(this.discoveryTtlMs) ||
      this.discoveryTtlMs < 0 ||
      this.discoveryTtlMs > MAX_TIMER_MS ||
      !Number.isSafeInteger(this.defaultContextTokens) ||
      this.defaultContextTokens <= 0 ||
      !Number.isSafeInteger(this.maxOutputTokens) ||
      this.maxOutputTokens <= 0
    ) {
      throw new TypeError('Invalid provider registry limits');
    }
  }

  initialize(): Promise<void> {
    this.initialization ??= this.initializeRecords();
    return this.initialization;
  }

  private async initializeRecords(): Promise<void> {
    let entries: readonly ProviderConfigEntry[];
    let disabled: readonly DisabledProviderEntry[];
    if (this.options.entries !== undefined) {
      entries = this.options.entries;
      disabled = this.options.disabled ?? [];
    } else {
      if (this.options.paths === undefined || this.options.config === undefined) {
        throw new TypeError('Provider registry requires paths and config or explicit entries');
      }
      const loaded = await loadProviderConfig(this.options.paths, {
        config: this.options.config,
        policy: this.policy,
        logger: this.logger,
      });
      entries = loaded.entries;
      disabled = loaded.disabled;
      if (loaded.bootstrapped) {
        this.logger?.info('bootstrapped local provider configuration', {
          providerCount: entries.length,
        });
      }
    }

    for (const entry of entries) {
      let provider: Provider | null = null;
      let factoryFailed = false;
      try {
        provider = this.options.providerFactory
          ? this.options.providerFactory(entry, this.factoryOptions())
          : this.defaultProvider(entry);
      } catch {
        factoryFailed = true;
        this.logger?.warn('provider factory rejected an entry; provider disabled', {
          providerId: entry.id,
        });
      }
      this.records.set(entry.id, {
        id: entry.id,
        name: entry.name,
        config: entry,
        provider,
        disabledReason: factoryFailed ? 'factory' : null,
        cache: emptyCache(),
      });
    }
    for (const entry of disabled) {
      if (entry.id === undefined || this.records.has(entry.id)) continue;
      this.records.set(entry.id, {
        id: entry.id,
        name: entry.name ?? entry.id,
        config: null,
        provider: null,
        disabledReason: entry.reason,
        cache: emptyCache(),
      });
    }
  }

  private factoryOptions(): ProviderFactoryOptions {
    return {
      defaultContextTokens: this.defaultContextTokens,
      maxOutputTokens: this.maxOutputTokens,
      policy: this.policy,
      ...(this.options.resolveDns !== undefined ? { resolveDns: this.options.resolveDns } : {}),
      ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
    };
  }

  private defaultProvider(entry: ProviderConfigEntry): Provider {
    const factory = this.factoryOptions();
    return new LlamaCppProvider({
      baseUrl: entry.baseUrl,
      ...(entry.apiKey !== undefined ? { apiKey: entry.apiKey } : {}),
      timeoutMs: entry.timeoutMs,
      defaultContextTokens: factory.defaultContextTokens,
      maxOutputTokens: factory.maxOutputTokens,
      ssrfPolicy: factory.policy,
      ...(factory.resolveDns !== undefined ? { resolveDns: factory.resolveDns } : {}),
      ...(factory.fetchImpl !== undefined ? { fetchImpl: factory.fetchImpl } : {}),
    });
  }

  private assertOpen(): void {
    if (this.closed) throw AppError.providerUnavailable();
  }

  private require(providerId: string): RegisteredProvider {
    this.assertOpen();
    const record = this.records.get(providerId);
    if (record === undefined) throw AppError.providerNotFound();
    return record;
  }

  /** Synchronous inspection for composition after ready; never exposes config secrets. */
  getProviderSync(providerId: string): Provider | undefined {
    return this.records.get(providerId)?.provider ?? undefined;
  }

  private fresh(record: RegisteredProvider): boolean {
    return (
      record.cache.lastGood !== null &&
      !record.cache.stale &&
      record.cache.lastSuccessAt !== null &&
      record.cache.expiresAt !== null &&
      this.now() < record.cache.expiresAt
    );
  }

  private status(record: RegisteredProvider): ProviderStatus {
    if (record.disabledReason !== null || record.provider === null) return 'disabled';
    if (record.cache.lastGood === null) return 'unavailable';
    return this.fresh(record) ? 'ready' : 'stale';
  }

  private resolve(record: RegisteredProvider, model?: ModelInfo): ResolvedProviderCapabilities {
    if (record.config === null || record.provider === null) {
      throw AppError.providerUnavailable();
    }
    return resolveProviderCapabilities({
      providerId: record.id,
      config: record.config,
      provider: record.provider,
      defaultContextTokens: this.defaultContextTokens,
      evidence: this.options.evidence ?? PHASE5_CAPABILITY_EVIDENCE,
      ...(model !== undefined ? { model, discoveredContextTokens: model.contextLength } : {}),
      ...(this.logger !== undefined ? { logger: this.logger } : {}),
    });
  }

  private effectiveModel(record: RegisteredProvider, model: ModelInfo): ModelInfo {
    const resolved = this.resolve(record, model);
    return resolved.sources.contextTokens === 'default'
      ? { id: model.id }
      : { id: model.id, contextLength: resolved.contextTokens };
  }

  private group(record: RegisteredProvider): ProviderModelGroup {
    const status = this.status(record);
    const models = (record.cache.lastGood ?? []).map((model) =>
      record.provider === null ? { id: model.id } : this.effectiveModel(record, model),
    );
    return {
      providerId: record.id,
      providerName: record.name,
      status,
      stale: status === 'stale',
      models,
    };
  }

  private async refresh(record: RegisteredProvider): Promise<void> {
    this.assertOpen();
    if (record.disabledReason !== null || record.provider === null || record.config === null) {
      throw AppError.providerUnavailable();
    }
    if (record.cache.refresh !== null) return record.cache.refresh;
    const provider = record.provider;
    const pending = (async () => {
      try {
        // Only a fully validated successful response replaces the last-good list.
        const models = normalizeDiscoveredModels(await provider.listModels());
        const succeededAt = this.now();
        record.cache.lastGood = models;
        record.cache.lastSuccessAt = succeededAt;
        record.cache.expiresAt = succeededAt + this.discoveryTtlMs;
        record.cache.stale = false;
        record.cache.lastError = null;
      } catch (error) {
        const safe = asAppError(error);
        record.cache.stale = true;
        record.cache.lastError = safe;
        throw safe;
      } finally {
        record.cache.refresh = null;
      }
    })();
    record.cache.refresh = pending;
    return pending;
  }

  private revalidateInBackground(record: RegisteredProvider): void {
    if (record.cache.refresh !== null) return;
    void this.refresh(record).catch((error: unknown) => {
      this.logger?.warn('provider discovery revalidation failed', {
        providerId: record.id,
        code: error instanceof AppError ? error.code : ErrorCode.PROVIDER_ERROR,
      });
    });
  }

  private async groupWithDiscovery(record: RegisteredProvider): Promise<ProviderModelGroup> {
    if (record.disabledReason !== null || record.provider === null) return this.group(record);
    if (this.fresh(record)) return this.group(record);
    if (record.cache.lastGood !== null) {
      // Stale-while-revalidate: return last good immediately and dedupe one refresh.
      this.revalidateInBackground(record);
      return this.group(record);
    }
    try {
      await this.refresh(record);
    } catch {
      // Never-successful providers are unavailable with an empty list. The
      // actual error remains available to validatePair/manual refresh callers.
    }
    return this.group(record);
  }

  async listProviderModels(): Promise<ProviderModelGroup[]> {
    await this.initialize();
    this.assertOpen();
    return Promise.all([...this.records.values()].map((record) => this.groupWithDiscovery(record)));
  }

  async listProviders(): Promise<ProviderInfo[]> {
    await this.initialize();
    this.assertOpen();
    const groups = await this.listProviderModels();
    return groups.map((group) => {
      const record = this.require(group.providerId);
      let capabilities: ProviderCapabilities = {
        vision: false,
        reasoning: false,
        tools: false,
        requestTokenCount: false,
      };
      let sources: ProviderCapabilitySources = {
        vision: 'default',
        reasoning: 'default',
        tools: 'default',
        requestTokenCount: 'fallback',
        contextTokens: 'default',
      };
      if (record.provider !== null && record.config !== null) {
        const resolved = this.resolve(record, record.cache.lastGood?.[0]);
        capabilities = resolved.capabilities;
        sources = resolved.sources;
      }
      return {
        id: record.id,
        name: record.name,
        status: group.status,
        capabilities,
        capabilitySources: sources,
      };
    });
  }

  /** Explicit manual refresh; failures retain last-good as stale and throw the safe cause. */
  async refreshProviderModels(providerId: string): Promise<ProviderModelGroup> {
    await this.initialize();
    const record = this.require(providerId);
    await this.refresh(record);
    return this.group(record);
  }

  /**
   * Authoritative server-side pair validation. A stale/missing cache gets one
   * refresh; a fresh-cache miss gets exactly one refresh. Stale data is never
   * accepted as fresh validation evidence after a failed revalidation.
   */
  async validatePair(providerId: string, modelId: string): Promise<ValidatedProviderModel> {
    await this.initialize();
    const record = this.require(providerId);
    if (record.disabledReason !== null || record.provider === null || record.config === null) {
      throw AppError.providerUnavailable();
    }
    const wasFresh = this.fresh(record);
    if (!wasFresh) await this.refresh(record);
    let models = record.cache.lastGood ?? [];
    if (!models.some((model) => model.id === modelId)) {
      // Exactly one refresh on a miss, including a miss in the initial lookup.
      await this.refresh(record);
      models = record.cache.lastGood ?? [];
    }
    const model = models.find((candidate) => candidate.id === modelId);
    if (model === undefined) throw AppError.modelNotFound();
    const resolved = this.resolve(record, model);
    return {
      providerId,
      modelId,
      provider: record.provider,
      model: this.effectiveModel(record, model),
      timeoutMs: record.config.timeoutMs,
      contextTokens: resolved.contextTokens,
      capabilities: resolved.capabilities,
      capabilitySources: resolved.sources,
      countRequestTokens: resolved.countRequestTokens,
      exactBodyCounterEnabled: resolved.exactBodyCounterEnabled,
    };
  }

  close(): void {
    this.closed = true;
  }
}
