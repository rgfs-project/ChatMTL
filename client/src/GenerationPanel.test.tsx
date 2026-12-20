// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GenerationState, type GenerationSnapshot } from '@shared/generation';

import GenerationPanel from './GenerationPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fetchMock = vi.fn();

class MockEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: MockEventSource[] = [];
  readonly url: string;
  closed = false;
  readyState = MockEventSource.CONNECTING;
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
    this.readyState = MockEventSource.CLOSED;
  }

  emit(type: string, data: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: JSON.stringify(data) } as MessageEvent<string>);
    }
  }

  open(): void {
    this.readyState = MockEventSource.OPEN;
    this.onopen?.(new Event('open'));
  }

  /** Transient failure: EventSource keeps reconnecting itself. */
  fail(): void {
    this.readyState = MockEventSource.CONNECTING;
    this.onerror?.(new Event('error'));
  }

  /** Fatal failure: the server refused the stream; EventSource will not retry. */
  failClosed(): void {
    this.readyState = MockEventSource.CLOSED;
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

  it('ignores a late restore that resolves after a newer send (out-of-order)', async () => {
    window.localStorage.setItem('chatds.phase2.generation', 'generation-1');
    let resolveRestore!: (value: Response) => void;
    const restoreResponse = new Promise<Response>((resolve) => {
      resolveRestore = resolve;
    });
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/models') {
        return Promise.resolve(jsonResponse({ models: [{ id: 'mock-model' }] }));
      }
      if (url === '/api/generations/generation-1' && method === 'GET') return restoreResponse;
      if (url === '/api/generations' && method === 'POST') {
        return Promise.resolve(
          jsonResponse({ generationId: 'generation-2', assistantMessageId: 'assistant-2' }, 202),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch ${method} ${url}`));
    });

    render(<GenerationPanel />);
    expect(await screen.findByRole('option', { name: 'mock-model' })).toBeTruthy();
    // The in-flight initial restore is distinct from no active generation.
    expect(await screen.findByText('Restoring generation…')).toBeTruthy();

    // Send a new generation while the restore is still in flight.
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'New message' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // The stale restore resolves late; it must not overwrite generation-2,
    // close its stream, or retarget Cancel.
    await act(async () => {
      resolveRestore(
        jsonResponse(
          snapshot({
            generationId: 'generation-1',
            assistantMessageId: 'assistant-1',
            content: 'stale',
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText('stale')).toBeNull();
    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.instances[0]?.url).toContain('generation-2');
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('treats a CLOSED stream as fatal, forgets a missing generation, and re-enables the composer', async () => {
    await renderReady();
    const source = await startGeneration();
    act(() => {
      source.open();
      source.emit('snapshot', snapshot());
    });
    expect(screen.getByText('Generation is streaming.')).toBeTruthy();

    // The record is gone server-side (evicted/missing).
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/generations/generation-1' && method === 'GET') {
        return Promise.resolve(
          jsonResponse(
            { error: { code: 'GENERATION_NOT_FOUND', message: 'Generation not found' } },
            404,
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch ${method} ${url}`));
    });
    await act(async () => {
      source.failClosed();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(await screen.findByText(/no longer available/)).toBeTruthy();
    expect(window.localStorage.getItem('chatds.phase2.generation')).toBeNull();
    expect(screen.getByText('No active generation.')).toBeTruthy();
    expect(source.closed).toBe(true);
    // The stale assistant message is marked failed, not left streaming.
    expect((await screen.findAllByText('Generation failed')).length).toBeGreaterThan(0);
    // A usable state is restored: the composer accepts a new send.
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Next' } });
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('keeps reconnecting state for a transient stream failure', async () => {
    await renderReady();
    const source = await startGeneration();
    act(() => {
      source.open();
      source.emit('snapshot', snapshot());
      source.fail();
    });
    expect(await screen.findByText('Connection lost. Reconnecting…')).toBeTruthy();
    expect(window.localStorage.getItem('chatds.phase2.generation')).toBe('generation-1');
  });

  it('marks a failed send not-sent, excludes it from history, and requires explicit retry', async () => {
    await renderReady();
    let failPost = true;
    const postBodies: string[] = [];
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/models') {
        return Promise.resolve(jsonResponse({ models: [{ id: 'mock-model' }] }));
      }
      if (url === '/api/generations' && method === 'POST') {
        postBodies.push(String(init?.body));
        if (failPost) {
          return Promise.resolve(
            jsonResponse({ error: { code: 'INTERNAL', message: 'Internal server error' } }, 500),
          );
        }
        return Promise.resolve(
          jsonResponse({ generationId: 'generation-2', assistantMessageId: 'assistant-2' }, 202),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch ${method} ${url}`));
    });

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'poison draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(await screen.findByText('Not sent')).toBeTruthy();
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('');

    // A later send must not automatically include the failed draft.
    failPost = false;
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'second message' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]).not.toContain('poison draft');
    expect(postBodies[1]).toContain('second message');

    // Finish the second generation so retry becomes available, then retry
    // the failed draft explicitly.
    act(() => {
      MockEventSource.instances.at(-1)?.emit(
        'terminal',
        snapshot({
          generationId: 'generation-2',
          assistantMessageId: 'assistant-2',
          state: GenerationState.COMPLETED,
          terminalStatus: GenerationState.COMPLETED,
        }),
      );
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('poison draft');
    expect(screen.queryByText('Not sent')).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText('Message'));

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(postBodies).toHaveLength(3);
    expect(postBodies[2]).toContain('poison draft');
  });

  it('recovers an oversized (413) failed send without auto-resending it', async () => {
    await renderReady();
    const postBodies: string[] = [];
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/models') {
        return Promise.resolve(jsonResponse({ models: [{ id: 'mock-model' }] }));
      }
      if (url === '/api/generations' && method === 'POST') {
        postBodies.push(String(init?.body));
        return Promise.resolve(
          jsonResponse(
            { error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } },
            413,
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch ${method} ${url}`));
    });

    const oversized = 'x'.repeat(500);
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: oversized } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(await screen.findByText('Not sent')).toBeTruthy();
    expect(await screen.findByText('Request body too large')).toBeTruthy();

    // Explicit retry restores the draft to the composer.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe(oversized);
    expect(postBodies).toHaveLength(1);
  });

  it('shows model-specific copy and retries model loading after a failure', async () => {
    let failModels = true;
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/models') {
        return failModels
          ? Promise.resolve(
              jsonResponse(
                {
                  error: {
                    code: 'PROVIDER_UNAVAILABLE',
                    message: 'The model provider is unavailable',
                  },
                },
                502,
              ),
            )
          : Promise.resolve(jsonResponse({ models: [{ id: 'mock-model' }] }));
      }
      return Promise.reject(new Error(`Unexpected fetch ${url}`));
    });
    render(<GenerationPanel />);

    // Model-specific copy, announced in the assertive live region, and never
    // the generation-missing copy.
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The model provider is unavailable');
    expect(screen.queryByText('This generation is no longer available.')).toBeNull();

    failModels = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry models' }));
    expect(await screen.findByRole('option', { name: 'mock-model' })).toBeTruthy();
  });

  it('offers a direct retry after a transient restore failure', async () => {
    window.localStorage.setItem('chatds.phase2.generation', 'generation-1');
    let failRestore = true;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/models') {
        return Promise.resolve(jsonResponse({ models: [{ id: 'mock-model' }] }));
      }
      if (url === '/api/generations/generation-1' && method === 'GET') {
        return failRestore
          ? Promise.reject(new Error('network down'))
          : Promise.resolve(jsonResponse(snapshot({ content: 'restored' })));
      }
      return Promise.reject(new Error(`Unexpected fetch ${method} ${url}`));
    });
    render(<GenerationPanel />);

    expect(await screen.findByRole('button', { name: 'Retry restore' })).toBeTruthy();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Cannot connect to the server');
    expect(screen.getByText('No active generation.')).toBeTruthy();

    failRestore = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry restore' }));
    expect(await screen.findByText('restored')).toBeTruthy();
  });

  it('keeps the composer focused and editable when Enter submits, with sending guarded', async () => {
    await renderReady();
    const composer = screen.getByLabelText('Message') as HTMLTextAreaElement;
    composer.focus();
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
    // Focus is not dropped by disabling the focused textarea.
    expect(document.activeElement).toBe(composer);
    expect(composer.disabled).toBe(false);

    // Drafting stays usable while the generation runs; Enter is guarded.
    act(() => {
      const source = MockEventSource.instances.at(-1);
      source?.open();
      source?.emit('snapshot', snapshot());
    });
    expect(screen.getByText('Generation is streaming.')).toBeTruthy();
    fireEvent.change(composer, { target: { value: 'draft while streaming' } });
    fireEvent.keyDown(composer, { key: 'Enter', shiftKey: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/generations')).toHaveLength(1);
    expect(composer.value).toBe('draft while streaming');
    expect(document.activeElement).toBe(composer);
  });
});
