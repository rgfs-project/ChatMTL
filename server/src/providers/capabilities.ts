import type {
  ModelInfo,
  ProviderCapabilities,
  ProviderCapabilitySources,
} from '@shared/generation';

import type { Logger } from '../logger';
import { fallbackTokenCount, validCounterResult, type ExactBodyTokenCounter } from './counting';
import type { Provider } from './types';

export type EvidenceVerification = 'verified' | 'unverified' | 'unknown';

export interface ProviderCapabilityEvidence {
  discoveryCapabilities?: EvidenceVerification;
  /** Verified only for this adapter's exact serialized request body, never a generic probe. */
  requestTokenCount?: EvidenceVerification;
  discoveryContextTokens?: EvidenceVerification;
  /** Schema-valid explicit config is verified unless a record explicitly says otherwise. */
  configContextTokens?: EvidenceVerification;
}

export type CapabilityEvidenceRecord = Readonly<Record<string, ProviderCapabilityEvidence>>;
export type CapabilityEvidenceSource =
  CapabilityEvidenceRecord | ((providerId: string) => ProviderCapabilityEvidence | undefined);

/**
 * No live provider capability is pre-verified. In particular, the current
 * llama.cpp notes are UNVERIFIED and cannot enable discovery capabilities,
 * discovery context lengths, or request-level counting.
 */
export const PHASE5_CAPABILITY_EVIDENCE: CapabilityEvidenceRecord = {};

export interface CapabilityConfig {
  capabilities: {
    vision?: boolean;
    reasoning?: boolean;
    tools?: boolean;
    requestTokenCount?: boolean;
  };
  contextTokens?: number;
}

export interface ResolvedProviderCapabilities {
  capabilities: ProviderCapabilities;
  sources: ProviderCapabilitySources;
  contextTokens: number;
  countRequestTokens: ExactBodyTokenCounter;
  exactBodyCounterEnabled: boolean;
}

function evidenceFor(
  source: CapabilityEvidenceSource | undefined,
  providerId: string,
): ProviderCapabilityEvidence {
  if (typeof source === 'function') return source(providerId) ?? {};
  return source?.[providerId] ?? source?.['*'] ?? {};
}

function validContext(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

export function resolveProviderCapabilities(options: {
  providerId: string;
  config: CapabilityConfig;
  provider: Provider;
  defaultContextTokens: number;
  evidence?: CapabilityEvidenceSource;
  discoveredContextTokens?: number;
  model?: ModelInfo;
  logger?: Logger;
}): ResolvedProviderCapabilities {
  const evidence = evidenceFor(options.evidence, options.providerId);
  const discovered = options.provider.discoveredCapabilities;
  const useDiscovery = evidence.discoveryCapabilities === 'verified';
  const capability = (
    key: 'vision' | 'reasoning' | 'tools',
  ): { value: boolean; source: ProviderCapabilitySources[typeof key] } => {
    if (useDiscovery) {
      // With verified discovery, an absent capability is unsupported too;
      // notably, tools never falls back to a config true in this mode.
      return { value: discovered?.[key] === true, source: 'discovery' };
    }
    const configured = options.config.capabilities[key];
    return typeof configured === 'boolean'
      ? { value: configured, source: 'config' }
      : { value: false, source: 'default' };
  };
  const vision = capability('vision');
  const reasoning = capability('reasoning');
  const tools = capability('tools');

  const counter = options.provider.countRequestTokens;
  const exactBodyCounterEnabled =
    options.config.capabilities.requestTokenCount === true &&
    evidence.requestTokenCount === 'verified' &&
    typeof counter === 'function';
  const countRequestTokens: ExactBodyTokenCounter = async (body) => {
    if (!exactBodyCounterEnabled || counter === undefined) return fallbackTokenCount(body);
    try {
      const result = await counter.call(options.provider, body);
      if (validCounterResult(result)) return result;
    } catch {
      // Counter failure is not allowed to turn into an upstream generation
      // failure or to bypass the deterministic fallback.
    }
    options.logger?.warn('invalid provider token counter; using exact-body fallback', {
      providerId: options.providerId,
    });
    return fallbackTokenCount(body);
  };

  const configContextVerified =
    validContext(options.config.contextTokens) &&
    evidence.configContextTokens !== 'unverified' &&
    evidence.configContextTokens !== 'unknown';
  const discoveredContext = options.discoveredContextTokens ?? options.model?.contextLength;
  const discoveryContextVerified =
    evidence.discoveryContextTokens === 'verified' && validContext(discoveredContext);
  const contextTokens = configContextVerified
    ? options.config.contextTokens
    : discoveryContextVerified
      ? discoveredContext
      : options.defaultContextTokens;
  const contextSource = configContextVerified
    ? 'config'
    : discoveryContextVerified
      ? 'discovery'
      : 'default';

  return {
    capabilities: {
      vision: vision.value,
      reasoning: reasoning.value,
      tools: tools.value,
      requestTokenCount: exactBodyCounterEnabled,
    },
    sources: {
      vision: vision.source,
      reasoning: reasoning.source,
      tools: tools.source,
      requestTokenCount: exactBodyCounterEnabled ? 'verified-exact-body' : 'fallback',
      contextTokens: contextSource,
    },
    contextTokens: contextTokens ?? options.defaultContextTokens,
    countRequestTokens,
    exactBodyCounterEnabled,
  };
}
