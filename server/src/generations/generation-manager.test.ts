import { afterEach, describe, expect, it, vi } from 'vitest';

import { ErrorCode } from '@shared/errors';
import { GenerationState, type GenerationSseEvent, type ModelInfo } from '@shared/generation';

import { MAX_TIMER_MS } from '../config';
import { AppError } from '../errors/app-error';
import { ProviderError } from '../providers/errors';
import type { Provider, ProviderChatRequest, ProviderStreamCallbacks } from '../providers/types';
import { GenerationManager } from './generation-manager';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

interface ControlledStream {
  request: ProviderChatRequest;
  callbacks: ProviderStreamCallbacks;
  completion: ReturnType<typeof deferred<void>>;
}

class ControlledProvider implements Provider {
  readonly models: ModelInfo[] = [{ id: 'model-a' }, { id: 'model-b' }];
  readonly streams = new Map<string, ControlledStream>();
  readonly cancelCalls: string[] = [];
  private readonly startWaiters = new Map<string, ReturnType<typeof deferred<void>>>();

  async listModels(): Promise<ModelInfo[]> {
    return this.models.map((model) => ({ ...model }));
  }

  streamChat(request: ProviderChatRequest, callbacks: ProviderStreamCallbacks): Promise<void> {
    const completion = deferred<void>();
    this.streams.set(request.requestId, { request, callbacks, completion });
    this.startWaiters.get(request.requestId)?.resolve();
    return completion.promise;
  }

  async cancel(requestId: string): Promise<void> {
    this.cancelCalls.push(requestId);
  }

  waitForStream(id: string): Promise<void> {
    if (this.streams.has(id)) return Promise.resolve();
    const waiter = deferred<void>();
    this.startWaiters.set(id, waiter);
    return waiter.promise;
  }
}

class BlockingDiscoveryProvider extends ControlledProvider {
  readonly discovery = deferred<ModelInfo[]>();

  override async listModels(): Promise<ModelInfo[]> {
    return this.discovery.promise;
  }
}

let manager: GenerationManager | undefined;

afterEach(() => {
  manager?.close();
  manager = undefined;
});

function makeManager(
  provider: ControlledProvider,
  options: { retentionMs?: number; cap?: number; timeoutMs?: number; now?: () => number } = {},
) {
  manager = new GenerationManager({
    provider,
    retentionMs: options.retentionMs ?? 60_000,
    cap: options.cap ?? 100,
    timeoutMs: options.timeoutMs ?? 60_000,
    now: options.now,
  });
  return manager;
}

async function startControlled(
  provider: ControlledProvider,
  manager: GenerationManager,
  model = 'model-a',
) {
  const created = await manager.start({
    model,
    messages: [{ role: 'user', content: 'hello' }],
  });
  const started = provider.waitForStream(created.generationId);
  await started;
  const stream = provider.streams.get(created.generationId);
  if (stream === undefined) throw new Error('controlled stream was not registered');
  return { created, stream };
}

function terminalObserver(manager: GenerationManager, id: string) {
  const terminal = deferred<GenerationSseEvent>();
  const events: GenerationSseEvent[] = [];
  const observer = {
    send(event: GenerationSseEvent) {
      events.push(event);
      if (event.event === 'terminal') terminal.resolve(event);
    },
  };
  const observation = manager.observe(id, observer);
  return { terminal: terminal.promise, events, observation, observer };
}

describe('GenerationManager', () => {
  it('runs pending → streaming → completed with separate reasoning and monotonic events', async () => {
    const provider = new ControlledProvider();
    const manager = makeManager(provider);
    const { created, stream } = await startControlled(provider, manager);
    const observed = terminalObserver(manager, created.generationId);

    stream.callbacks.onReasoning('think ');
    stream.callbacks.onContent('answer');
    stream.callbacks.onReasoning('more');
    stream.completion.resolve();
    await observed.terminal;

    const snapshot = manager.getSnapshot(created.generationId);
    expect(snapshot).toMatchObject({
      generationId: created.generationId,
      assistantMessageId: created.assistantMessageId,
      state: GenerationState.COMPLETED,
      terminalStatus: GenerationState.COMPLETED,
      content: 'answer',
      reasoning: 'think more',
    });
    expect(observed.events.map((event) => event.event)).toEqual([
      'reasoning',
      'content',
      'reasoning',
      'terminal',
    ]);
    expect(observed.events.map((event) => event.id)).toEqual([2, 3, 4, 5]);
    expect(JSON.stringify(snapshot)).not.toContain('hello');
  });

  it('rejects an unknown model before starting provider work', async () => {
    const provider = new ControlledProvider();
    const manager = makeManager(provider);

    await expect(
      manager.start({ model: 'missing', messages: [{ role: 'user', content: 'hello' }] }),
    ).rejects.toMatchObject({ code: ErrorCode.MODEL_NOT_FOUND, status: 400 });
    expect(provider.streams.size).toBe(0);
    expect(manager.size).toBe(0);
  });

  it('does not leave a pending id when shutdown wins model discovery', async () => {
    const provider = new BlockingDiscoveryProvider();
    const manager = makeManager(provider);
    const outcome = manager
      .start({ model: 'model-a', messages: [{ role: 'user', content: 'hello' }] })
      .then(
        () => null,
        (error: unknown) => error,
      );

    manager.close();
    provider.discovery.resolve(provider.models);
    const error = await outcome;
    expect(error).toMatchObject({ code: ErrorCode.PROVIDER_UNAVAILABLE });
    expect(manager.size).toBe(0);
    expect(provider.streams.size).toBe(0);
  });

  it('maps provider failure to one failed terminal state', async () => {
    const provider = new ControlledProvider();
    const manager = makeManager(provider);
    const { created, stream } = await startControlled(provider, manager);
    const observed = terminalObserver(manager, created.generationId);

    stream.completion.reject(new ProviderError(ErrorCode.PROVIDER_ERROR));
    await observed.terminal;
    stream.completion.reject(new ProviderError(ErrorCode.PROVIDER_ERROR));

    expect(manager.getSnapshot(created.generationId).state).toBe(GenerationState.FAILED);
    expect(observed.events.filter((event) => event.event === 'terminal')).toHaveLength(1);
  });

  it('maps the generation deadline to timed_out and aborts upstream work', async () => {
    const provider = new ControlledProvider();
    const manager = makeManager(provider, { timeoutMs: 15 });
    const { created } = await startControlled(provider, manager);
    const observed = terminalObserver(manager, created.generationId);

    await observed.terminal;
    expect(manager.getSnapshot(created.generationId).state).toBe(GenerationState.TIMED_OUT);
    expect(provider.cancelCalls).toEqual([created.generationId]);
  });

  it('INV-05: cancel wins a cancel/complete race and late chunks are dropped', async () => {
    const provider = new ControlledProvider();
    const manager = makeManager(provider);
    const { created, stream } = await startControlled(provider, manager);
    const observed = terminalObserver(manager, created.generationId);

    manager.cancel(created.generationId);
    stream.callbacks.onContent('late content');
    stream.callbacks.onReasoning('late reasoning');
    stream.completion.resolve();
    await observed.terminal;
    manager.cancel(created.generationId);

    expect(manager.getSnapshot(created.generationId)).toMatchObject({
      state: GenerationState.CANCELLED,
      content: '',
      reasoning: '',
    });
    expect(observed.events.filter((event) => event.event === 'terminal')).toHaveLength(1);
  });

  it('INV-05: completion wins when it reaches the guard first', async () => {
    const provider = new ControlledProvider();
    const manager = makeManager(provider);
    const { created, stream } = await startControlled(provider, manager);
    const observed = terminalObserver(manager, created.generationId);

    stream.completion.resolve();
    await observed.terminal;
    manager.cancel(created.generationId);
    stream.callbacks.onContent('late');

    expect(manager.getSnapshot(created.generationId).state).toBe(GenerationState.COMPLETED);
    expect(manager.getSnapshot(created.generationId).content).toBe('');
    expect(observed.events.filter((event) => event.event === 'terminal')).toHaveLength(1);
  });

  it('INV-06: removing an observer never cancels and reconnect gets a current snapshot', async () => {
    const provider = new ControlledProvider();
    const manager = makeManager(provider);
    const { created, stream } = await startControlled(provider, manager);
    const first = terminalObserver(manager, created.generationId);
    stream.callbacks.onContent('before disconnect');
    manager.unobserve(created.generationId, first.observer);

    stream.callbacks.onContent(' while away');
    const reconnected = terminalObserver(manager, created.generationId);
    expect(reconnected.observation.snapshotEvent.data).toMatchObject({
      content: 'before disconnect while away',
    });
    stream.completion.resolve();
    await reconnected.terminal;

    expect(provider.cancelCalls).toEqual([]);
    expect(first.events.some((event) => event.event === 'terminal')).toBe(false);
    expect(manager.getSnapshot(created.generationId).state).toBe(GenerationState.COMPLETED);
    expect(manager.getSnapshot(created.generationId).content).toBe('before disconnect while away');
  });

  it('evicts terminal generations after TTL but never active generations', async () => {
    let now = 1_000;
    const provider = new ControlledProvider();
    const manager = makeManager(provider, { retentionMs: 100, now: () => now });
    const { created, stream } = await startControlled(provider, manager);
    const observed = terminalObserver(manager, created.generationId);
    stream.completion.resolve();
    await observed.terminal;

    now += 99;
    manager.evictExpired();
    expect(manager.getSnapshot(created.generationId).state).toBe(GenerationState.COMPLETED);
    now += 1;
    manager.evictExpired();
    expect(() => manager.getSnapshot(created.generationId)).toThrow(AppError);
    expect(() => manager.getSnapshot(created.generationId)).toThrow(
      expect.objectContaining({ code: ErrorCode.GENERATION_NOT_FOUND }),
    );
  });

  it('evicts a terminal record when its retention timer fires (fake timers)', async () => {
    vi.useFakeTimers();
    try {
      const provider = new ControlledProvider();
      const manager = makeManager(provider, { retentionMs: 1_000 });
      const { created, stream } = await startControlled(provider, manager);
      const observed = terminalObserver(manager, created.generationId);
      stream.completion.resolve();
      await observed.terminal;

      vi.advanceTimersByTime(999);
      expect(manager.getSnapshot(created.generationId).state).toBe(GenerationState.COMPLETED);
      vi.advanceTimersByTime(1);
      expect(() => manager.getSnapshot(created.generationId)).toThrow(
        expect.objectContaining({ code: ErrorCode.GENERATION_NOT_FOUND }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not TTL-evict an active generation', async () => {
    let now = 1_000;
    const provider = new ControlledProvider();
    const manager = makeManager(provider, { retentionMs: 1, now: () => now });
    const { created } = await startControlled(provider, manager);
    now += 10_000;
    manager.evictExpired();
    expect(manager.getSnapshot(created.generationId).state).toBe(GenerationState.STREAMING);
  });

  it('caps retained records oldest-first', async () => {
    const provider = new ControlledProvider();
    const manager = makeManager(provider, { cap: 1 });
    const first = await startControlled(provider, manager);
    const firstTerminal = terminalObserver(manager, first.created.generationId);
    first.stream.completion.resolve();
    await firstTerminal.terminal;

    const second = await startControlled(provider, manager, 'model-b');
    expect(manager.size).toBe(1);
    expect(() => manager.getSnapshot(first.created.generationId)).toThrow(
      expect.objectContaining({ code: ErrorCode.GENERATION_NOT_FOUND }),
    );
    expect(manager.getSnapshot(second.created.generationId).state).toBe(GenerationState.STREAMING);
  });

  it('INV-05: cap pressure cancels an active oldest record through the guard', async () => {
    const provider = new ControlledProvider();
    const manager = makeManager(provider, { cap: 1 });
    const first = await startControlled(provider, manager);
    const firstTerminal = terminalObserver(manager, first.created.generationId);

    const second = await startControlled(provider, manager, 'model-b');
    await firstTerminal.terminal;
    expect(provider.cancelCalls).toContain(first.created.generationId);
    expect(() => manager.getSnapshot(first.created.generationId)).toThrow(
      expect.objectContaining({ code: ErrorCode.GENERATION_NOT_FOUND }),
    );
    expect(manager.getSnapshot(second.created.generationId).state).toBe(GenerationState.STREAMING);
    expect(firstTerminal.events.filter((event) => event.event === 'terminal')).toHaveLength(1);
  });

  it('rejects timer limits above the Node setTimeout boundary', () => {
    const provider = new ControlledProvider();
    expect(() => new GenerationManager({ provider, timeoutMs: MAX_TIMER_MS + 1 })).toThrow(
      TypeError,
    );
    expect(() => new GenerationManager({ provider, retentionMs: MAX_TIMER_MS + 1 })).toThrow(
      TypeError,
    );
    manager = new GenerationManager({
      provider,
      timeoutMs: MAX_TIMER_MS,
      retentionMs: MAX_TIMER_MS,
    });
    expect(manager.size).toBe(0);
  });

  it('evicts the oldest terminal record first and never cancels active work while one exists', async () => {
    let now = 1_000;
    const provider = new ControlledProvider();
    const manager = makeManager(provider, { cap: 2, now: () => now++ });
    const active = await startControlled(provider, manager, 'model-a');
    const terminal = await startControlled(provider, manager, 'model-b');
    const terminalObserved = terminalObserver(manager, terminal.created.generationId);
    terminal.stream.completion.resolve();
    await terminalObserved.terminal;

    // Cap pressure with one active (oldest) and one terminal (newer) record:
    // the terminal record is evicted; the active generation keeps running.
    const incoming = await startControlled(provider, manager, 'model-a');
    expect(manager.size).toBe(2);
    expect(() => manager.getSnapshot(terminal.created.generationId)).toThrow(
      expect.objectContaining({ code: ErrorCode.GENERATION_NOT_FOUND }),
    );
    expect(manager.getSnapshot(active.created.generationId).state).toBe(GenerationState.STREAMING);
    expect(manager.getSnapshot(incoming.created.generationId).state).toBe(
      GenerationState.STREAMING,
    );
    expect(provider.cancelCalls).toEqual([]);
  });
});
