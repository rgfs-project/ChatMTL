import { describe, expect, it } from 'vitest';

import {
  createGenerationSnapshot,
  createModelsResponse,
  GenerationState,
  isGenerationCreated,
  isGenerationSnapshot,
  isModelsResponse,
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
});
