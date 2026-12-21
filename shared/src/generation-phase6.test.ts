import { describe, expect, it } from 'vitest';

import {
  createGenerationSnapshot,
  createGenerationTerminalEvent,
  GenerationState,
  isGenerationTerminalEvent,
  isPhase6GenerationSnapshot,
} from './generation';

const base = {
  generationId: '11111111-1111-4111-8111-111111111111',
  assistantMessageId: '22222222-2222-4222-8222-222222222222',
  model: 'fixture',
  coveredEventId: 0,
};

describe('Phase 6 generation DTO guards (INV-20)', () => {
  it('INV-20: accepts exactly the Live, Canonical, and Unpersisted snapshot variants', () => {
    const live = createGenerationSnapshot({
      ...base,
      state: GenerationState.STREAMING,
      content: 'a',
      reasoning: '',
      coveredEventId: 0,
      canonicalPersisted: false,
      contentOrigin: 'live',
      persistenceConflict: null,
      error: null,
    });
    expect(isPhase6GenerationSnapshot(live)).toBe(true);
    const canonical = createGenerationSnapshot({
      ...base,
      state: GenerationState.FAILED,
      content: 'prefix',
      reasoning: '',
      coveredEventId: 2,
      canonicalPersisted: true,
      contentOrigin: 'canonical',
      persistenceConflict: null,
      error: { code: 'INTERNAL' },
    });
    expect(isPhase6GenerationSnapshot(canonical)).toBe(true);
    const conflict = createGenerationSnapshot({
      ...base,
      state: GenerationState.FAILED,
      content: '',
      reasoning: '',
      coveredEventId: 2,
      canonicalPersisted: false,
      contentOrigin: 'unpersisted',
      persistenceConflict: { kind: 'canonical_write_failed', safeCode: 'INTERNAL' },
      error: { code: 'INTERNAL' },
    });
    expect(isPhase6GenerationSnapshot(conflict)).toBe(true);
  });

  it('INV-20: terminal markers are status-only and cannot erase resync content', () => {
    const terminal = createGenerationTerminalEvent({
      ...base,
      state: GenerationState.COMPLETED,
      coveredEventId: 4,
      canonicalPersisted: true,
      contentOrigin: 'canonical',
      persistenceConflict: null,
      error: null,
    });
    expect(isGenerationTerminalEvent(terminal)).toBe(true);
    expect('content' in terminal).toBe(false);
    expect('reasoning' in terminal).toBe(false);
    expect(isGenerationTerminalEvent({ ...terminal, content: 'bad' })).toBe(false);
    expect(isGenerationTerminalEvent({ ...terminal, coveredEventId: 0 })).toBe(false);
    expect(isGenerationTerminalEvent({ ...terminal, contentOrigin: 'live' })).toBe(false);
  });

  it('INV-20: rejects mismatched no-write mappings and nonempty conflict content', () => {
    const value = createGenerationSnapshot({
      ...base,
      state: GenerationState.FAILED,
      content: 'checkpoint-only',
      reasoning: '',
      coveredEventId: 1,
      canonicalPersisted: false,
      contentOrigin: 'unpersisted',
      persistenceConflict: { kind: 'group_conflict', safeCode: 'CONFLICT' },
      error: { code: 'CONFLICT' },
    });
    expect(isPhase6GenerationSnapshot(value)).toBe(false);
  });
});
