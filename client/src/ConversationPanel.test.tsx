// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConversationDetail } from '@shared/conversation';

import ConversationPanel from './ConversationPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = '11111111-1111-1111-1111-111111111111';
const GENERATION = '22222222-2222-2222-2222-222222222222';
const USER_MESSAGE = '33333333-3333-3333-3333-333333333333';
const ASSISTANT_MESSAGE = '44444444-4444-4444-4444-444444444444';
const STAMP = '2026-01-01T00:00:00.000Z';

function detail(
  title = 'New conversation',
  messages: ConversationDetail['messages'] = [],
): ConversationDetail {
  return { id: ID, title, createdAt: STAMP, updatedAt: STAMP, messages };
}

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
  private readonly listeners = new Map<string, (event: MessageEvent<string>) => void>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(name: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(name, listener);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}

const fetchMock = vi.fn();

beforeEach(() => {
  FakeEventSource.instances.length = 0;
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

function mockCommon(list: ConversationDetail[] = [detail()]) {
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/models') {
      return Promise.resolve(jsonResponse({ models: [{ id: 'model' }] }));
    }
    if (url === '/api/conversations' && method === 'GET') {
      return Promise.resolve(
        jsonResponse({
          conversations: list.map((item) => ({
            id: item.id,
            title: item.title,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            messageCount: item.messages.length,
            malformed: false,
          })),
        }),
      );
    }
    if (url === `/api/conversations/${ID}` && method === 'GET') {
      return Promise.resolve(jsonResponse(list[0] ?? detail()));
    }
    return Promise.resolve(
      jsonResponse({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404),
    );
  });
}

describe('ConversationPanel (INV-08, INV-14)', () => {
  it('INV-14: creates, opens, renames, and deletes a conversation', async () => {
    mockCommon([]);
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/models')
        return Promise.resolve(jsonResponse({ models: [{ id: 'model' }] }));
      if (url === '/api/conversations' && method === 'GET') {
        return Promise.resolve(jsonResponse({ conversations: [] }));
      }
      if (url === '/api/conversations' && method === 'POST') {
        return Promise.resolve(jsonResponse(detail(), 201));
      }
      if (url === `/api/conversations/${ID}` && method === 'GET') {
        return Promise.resolve(jsonResponse(detail()));
      }
      if (url === `/api/conversations/${ID}` && method === 'PATCH') {
        return Promise.resolve(jsonResponse(detail('Renamed')));
      }
      if (url === `/api/conversations/${ID}` && method === 'DELETE') {
        return Promise.resolve(jsonResponse(null, 204));
      }
      return Promise.resolve(
        jsonResponse({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404),
      );
    });
    render(<ConversationPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'New conversation' }));
    expect(await screen.findByDisplayValue('New conversation')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    expect(await screen.findByDisplayValue('Renamed')).toBeTruthy();
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ title: 'Renamed' });
    fireEvent.click(screen.getByRole('button', { name: 'Delete conversation' }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true),
    );
  });

  it('INV-08: sends only conversationId/model/content and observes the accepted generation', async () => {
    mockCommon();
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/models')
        return Promise.resolve(jsonResponse({ models: [{ id: 'model' }] }));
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
        return Promise.resolve(jsonResponse(detail()));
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
    render(<ConversationPanel />);
    const composer = await screen.findByLabelText('Message');
    fireEvent.change(composer, { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/api/generations' && init?.method === 'POST',
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        conversationId: ID,
        model: 'model',
        content: 'hello',
      });
    });
    expect(FakeEventSource.instances.some((source) => source.url.includes(GENERATION))).toBe(true);
  });

  it('INV-08: post-append 422 is saved-but-unaccepted and has no automatic/one-click resend', async () => {
    mockCommon();
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/models')
        return Promise.resolve(jsonResponse({ models: [{ id: 'model' }] }));
      if (url === '/api/conversations' && method === 'GET') {
        return Promise.resolve(
          jsonResponse({
            conversations: [
              {
                id: ID,
                title: 'New conversation',
                createdAt: STAMP,
                updatedAt: STAMP,
                messageCount: 1,
                malformed: false,
              },
            ],
          }),
        );
      }
      if (url === `/api/conversations/${ID}` && method === 'GET') {
        return Promise.resolve(
          jsonResponse(
            detail('New conversation', [{ type: 'user', id: USER_MESSAGE, body: 'hello' }]),
          ),
        );
      }
      if (url === '/api/generations' && method === 'POST') {
        return Promise.resolve(
          jsonResponse(
            {
              error: {
                code: 'CONTEXT_TOO_LARGE',
                message: 'Too large',
                details: { persistence: 'user-appended', userMessageId: USER_MESSAGE },
              },
            },
            422,
          ),
        );
      }
      return Promise.resolve(
        jsonResponse({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404),
      );
    });
    render(<ConversationPanel />);
    fireEvent.change(await screen.findByLabelText('Message'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(
      await screen.findByText(/The message was saved, but generation was not accepted/),
    ).toBeTruthy();
    expect(screen.getByText('No automatic retry will be sent.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    const generationPosts = () =>
      fetchMock.mock.calls.filter(
        ([url, init]) => String(url) === '/api/generations' && init?.method === 'POST',
      );
    expect(generationPosts()).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hello' } });
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(send);
    expect(generationPosts()).toHaveLength(1);
  });
});
