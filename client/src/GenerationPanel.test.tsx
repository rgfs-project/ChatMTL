// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GenerationState, type GenerationSnapshot } from '@shared/generation';

import GenerationPanel from './GenerationPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fetchMock = vi.fn();

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private readonly listeners = new Map<string, Set<(event: MessageEvent<string>) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: JSON.stringify(data) } as MessageEvent<string>);
    }
  }

  open(): void {
    this.onopen?.(new Event('open'));
  }

  fail(): void {
    this.onerror?.(new Event('error'));
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

function snapshot(overrides: Partial<GenerationSnapshot> = {}): GenerationSnapshot {
  return {
    generationId: 'generation-1',
    assistantMessageId: 'assistant-1',
    model: 'mock-model',
    state: GenerationState.STREAMING,
    content: '',
    reasoning: '',
    terminalStatus: null,
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  MockEventSource.instances = [];
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('EventSource', MockEventSource);
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/models') {
      return Promise.resolve(
        jsonResponse({ models: [{ id: 'mock-model' }, { id: 'mock-other' }] }),
      );
    }
    if (url === '/api/generations' && method === 'POST') {
      return Promise.resolve(
        jsonResponse({ generationId: 'generation-1', assistantMessageId: 'assistant-1' }, 202),
      );
    }
    if (url === '/api/generations/generation-1/cancel' && method === 'POST') {
      return Promise.resolve(
        jsonResponse(
          snapshot({ state: GenerationState.CANCELLED, terminalStatus: GenerationState.CANCELLED }),
        ),
      );
    }
    if (url === '/api/generations/generation-1') {
      return Promise.resolve(
        jsonResponse(snapshot({ content: 'restored', reasoning: 'saved thought' })),
      );
    }
    return Promise.reject(new Error(`Unexpected fetch ${method} ${url}`));
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  window.localStorage.clear();
});

async function renderReady() {
  render(<GenerationPanel />);
  expect(await screen.findByRole('option', { name: 'mock-model' })).toBeTruthy();
}

async function startGeneration() {
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Hello' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  const source = MockEventSource.instances.at(-1);
  if (source === undefined) throw new Error('EventSource was not created');
  return source;
}

describe('GenerationPanel', () => {
  it('discovers models and streams content separately from reasoning', async () => {
    await renderReady();
    const source = await startGeneration();

    act(() => {
      source.open();
      source.emit('snapshot', snapshot());
      source.emit('reasoning', { delta: 'think ' });
    });
    expect(document.querySelector('.reasoning-body')?.textContent).toBe('think ');
    expect(screen.getByText('Thinking')).toBeTruthy();

    act(() => source.emit('content', { delta: 'answer' }));
    expect(screen.getByText('answer')).toBeTruthy();
    expect(screen.getByText('Reasoning')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();

    act(() => {
      source.emit('reasoning', { delta: 'more' });
      source.emit('content', { delta: ' completed' });
      source.emit(
        'terminal',
        snapshot({
          state: GenerationState.COMPLETED,
          terminalStatus: GenerationState.COMPLETED,
          content: 'answer completed',
          reasoning: 'think more',
        }),
      );
    });

    expect((await screen.findAllByText('Completed')).length).toBeGreaterThan(0);
    expect(screen.getByText('Reasoning')).toBeTruthy();
    expect(screen.getByText('answer completed')).toBeTruthy();
    expect(source.closed).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/generations',
      expect.objectContaining({ method: 'POST' }),
    );
    const request = fetchMock.mock.calls.find(([url]) => url === '/api/generations')?.[1];
    expect(JSON.stringify(request?.body)).not.toContain('reasoning');
  });

  it('cancels through the server and displays the terminal state', async () => {
    await renderReady();
    const source = await startGeneration();
    act(() => source.emit('snapshot', snapshot()));

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/generations/generation-1/cancel',
      expect.objectContaining({ method: 'POST', body: '{}' }),
    );
    expect((await screen.findAllByText('Cancelled')).length).toBeGreaterThan(0);
    expect(source.closed).toBe(true);
  });

  it('restores a generation after reload and observes new events', async () => {
    window.localStorage.setItem('chatds.phase2.generation', 'generation-1');
    await renderReady();
    expect(await screen.findByText('restored')).toBeTruthy();
    expect(screen.getByText('saved thought')).toBeTruthy();
    const source = MockEventSource.instances.at(-1);
    expect(source).toBeDefined();

    act(() => {
      source!.emit('content', { delta: ' plus live' });
      source!.emit(
        'terminal',
        snapshot({
          state: GenerationState.COMPLETED,
          terminalStatus: GenerationState.COMPLETED,
          content: 'restored plus live',
          reasoning: 'saved thought',
        }),
      );
    });
    expect(await screen.findByText('restored plus live')).toBeTruthy();
  });

  it('reconnects observation without calling cancel', async () => {
    await renderReady();
    const first = await startGeneration();
    act(() => {
      first.emit('snapshot', snapshot());
      first.fail();
    });
    expect(await screen.findByText('Connection lost. Reconnecting…')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    const second = MockEventSource.instances.at(-1);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(first.closed).toBe(true);
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/api/generations/generation-1/cancel',
      expect.anything(),
    );
  });

  it('supports keyboard sending and keeps the composer label accessible', async () => {
    await renderReady();
    const composer = screen.getByLabelText('Message');
    fireEvent.change(composer, { target: { value: 'Keyboard message' } });
    fireEvent.keyDown(composer, { key: 'Enter', shiftKey: false });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/generations',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(screen.getByLabelText('Model')).toBeTruthy();
  });
});
