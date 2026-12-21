import { describe, expect, it } from 'vitest';

import {
  createGenerationSnapshot,
  createModelsResponse,
  createProviderModelsResponse,
  createProvidersResponse,
  GenerationState,
  isGenerationCreated,
  isGenerationSnapshot,
  isModelsResponse,
  isProviderModelsResponse,
  isProvidersResponse,
} from './generation';

describe('generation DTOs (INV-03, INV-04)', () => {
  it('builds snapshots explicitly with one terminal status', () => {
    expect(
      createGenerationSnapshot({
        generationId: 'g',
        assistantMessageId: 'a',
        model: 'm',
        state: GenerationState.COMPLETED,
        content: 'answer',
        reasoning: 'thought',
      }),
    ).toEqual({
      generationId: 'g',
      assistantMessageId: 'a',
      model: 'm',
      state: 'completed',
      content: 'answer',
      reasoning: 'thought',
      terminalStatus: 'completed',
    });
  });

  it('strips upstream model fields and rejects extra browser DTO fields', () => {
    const response = createModelsResponse([{ id: 'model', contextLength: 4096 }, { id: 'other' }]);
    expect(response).toEqual({ models: [{ id: 'model', contextLength: 4096 }, { id: 'other' }] });
    expect(isModelsResponse(response)).toBe(true);
    expect(isModelsResponse({ ...response, raw: 'upstream' })).toBe(false);
    expect(isGenerationCreated({ generationId: 'g', assistantMessageId: 'a' })).toBe(true);
    expect(isGenerationCreated({ generationId: 'g', assistantMessageId: 'a', key: 'secret' })).toBe(
      false,
    );
  });

  it('validates terminalStatus against state and rejects malformed snapshots', () => {
    const value = createGenerationSnapshot({
      generationId: 'g',
      assistantMessageId: 'a',
      model: 'm',
      state: GenerationState.STREAMING,
      content: '',
      reasoning: '',
    });
    expect(isGenerationSnapshot(value)).toBe(true);
    expect(isGenerationSnapshot({ ...value, terminalStatus: 'completed' })).toBe(false);
    expect(isGenerationSnapshot({ ...value, upstream: 'raw' })).toBe(false);
  });

  it('builds and guards grouped provider/model DTOs without internal fields', () => {
    const models = createProviderModelsResponse([
      {
        providerId: 'a',
        providerName: 'Provider A',
        status: 'stale',
        stale: true,
        models: [{ id: 'model', contextLength: 4096 }],
      },
    ]);
    expect(isProviderModelsResponse(models)).toBe(true);
    expect(isProviderModelsResponse({ ...models, raw: 'upstream' })).toBe(false);
    const internal = {
      id: 'a',
      name: 'Provider A',
      status: 'ready' as const,
      capabilities: { vision: false, reasoning: false, tools: false, requestTokenCount: false },
      capabilitySources: {
        vision: 'default' as const,
        reasoning: 'default' as const,
        tools: 'default' as const,
        requestTokenCount: 'fallback' as const,
        contextTokens: 'default' as const,
      },
      apiKey: 'must-not-leak',
      baseUrl: 'http://provider.test',
    };
    const providers = createProvidersResponse([internal]);
    expect(isProvidersResponse(providers)).toBe(true);
    expect(JSON.stringify(providers)).not.toContain('must-not-leak');
    expect(JSON.stringify(providers)).not.toContain('provider.test');
  });

  it('guards additive pair-aware snapshot errors and rejects unknown fields', () => {
    const value = createGenerationSnapshot({
      generationId: 'g',
      assistantMessageId: 'a',
      providerId: 'p',
      model: 'm',
      state: GenerationState.FAILED,
      content: 'partial',
      reasoning: '',
      error: { code: 'MODEL_NOT_FOUND' },
    });
    expect(isGenerationSnapshot(value)).toBe(true);
    expect(value).toMatchObject({
      providerId: 'p',
      error: { code: 'MODEL_NOT_FOUND' },
      content: 'partial',
    });
    expect(isGenerationSnapshot({ ...value, upstream: 'raw' })).toBe(false);
    expect(isGenerationSnapshot({ ...value, error: { code: 'NOT_A_CODE' } })).toBe(false);
  });
});
