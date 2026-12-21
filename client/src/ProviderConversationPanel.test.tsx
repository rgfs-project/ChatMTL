// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ConversationPanel from './ConversationPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = '11111111-1111-1111-1111-111111111111';
const GENERATION = '22222222-2222-2222-2222-222222222222';
const USER_MESSAGE = '33333333-3333-3333-3333-333333333333';
const ASSISTANT_MESSAGE = '44444444-4444-4444-4444-444444444444';
const STAMP = '2026-01-01T00:00:00.000Z';
const OPAQUE_MODEL = 'b:"Ω"';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

class FakeEventSource {
  static readonly CLOSED = 2;
  static readonly instances: FakeEventSource[] = [];
  readonly url: string;
  readyState = 0;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(): void {}
  close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }
}

const fetchMock = vi.fn();

beforeEach(() => {
  FakeEventSource.instances.length = 0;
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('EventSource', FakeEventSource);
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/models') {
      return Promise.resolve(
        jsonResponse({
          providers: [
            {
              providerId: 'a',
              providerName: 'Provider A',
              status: 'ready',
              stale: false,
              models: [{ id: 'shared' }],
            },
            {
              providerId: 'b',
              providerName: 'Provider B',
              status: 'stale',
              stale: true,
              models: [{ id: OPAQUE_MODEL }],
            },
            {
              providerId: 'down',
              providerName: 'Down',
              status: 'unavailable',
              stale: false,
              models: [],
            },
          ],
        }),
      );
    }
    if (url === '/api/conversations' && method === 'GET') {
      return Promise.resolve(
        jsonResponse({
          conversations: [
            {
              id: ID,
              title: 'New conversation',
              createdAt: STAMP,
              updatedAt: STAMP,
              messageCount: 0,
              malformed: false,
            },
          ],
        }),
      );
    }
    if (url === `/api/conversations/${ID}` && method === 'GET') {
      return Promise.resolve(
        jsonResponse({
          id: ID,
          title: 'New conversation',
          createdAt: STAMP,
          updatedAt: STAMP,
          messages: [],
        }),
      );
    }
    if (url === '/api/generations' && method === 'POST') {
      return Promise.resolve(
        jsonResponse(
          {
            generationId: GENERATION,
            userMessageId: USER_MESSAGE,
            assistantMessageId: ASSISTANT_MESSAGE,
          },
          202,
        ),
      );
    }
    return Promise.resolve(
      jsonResponse({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404),
    );
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe('Phase 5 grouped model selector', () => {
  it('shows provider/stale/unavailable groups and switches pair mid-conversation', async () => {
    const view = render(<ConversationPanel />);
    await waitFor(() => expect(view.container.querySelectorAll('optgroup')).toHaveLength(3));
    const labels = [...view.container.querySelectorAll('optgroup')].map((group) => group.label);
    expect(labels).toEqual([
      'Provider A — ready',
      'Provider B — stale (stale)',
      'Down — unavailable',
    ]);
    expect(screen.getByText('Provider unavailable')).toBeTruthy();
    const staleOption = [...view.container.querySelectorAll('option')].find(
      (option) => option.value === JSON.stringify(['b', OPAQUE_MODEL]),
    );
    expect(staleOption?.textContent).toBe(`${OPAQUE_MODEL} (stale)`);

    const detailReadsBeforeSwitch = fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url) === `/api/conversations/${ID}` && (init?.method ?? 'GET') === 'GET',
    ).length;
    fireEvent.change(screen.getByLabelText('Model'), {
      target: { value: JSON.stringify(['b', OPAQUE_MODEL]) },
    });
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          String(url) === `/api/conversations/${ID}` && (init?.method ?? 'GET') === 'GET',
      ),
    ).toHaveLength(detailReadsBeforeSwitch);

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hello B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/api/generations' && init?.method === 'POST',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        conversationId: ID,
        model: OPAQUE_MODEL,
        content: 'hello B',
        providerId: 'b',
      });
    });
  });
});
