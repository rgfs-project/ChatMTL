// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiFetch, setSessionCsrfToken, UNAUTHENTICATED_EVENT } from './fetch';

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockResolvedValue({ status: 200 } as Response);
});

afterEach(() => {
  setSessionCsrfToken(null);
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe('shared authenticated fetch wrapper', () => {
  it('INV-16: attaches the session CSRF token only to state-changing requests', async () => {
    setSessionCsrfToken('session-csrf');
    await apiFetch('/api/conversations', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: '{}',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations',
      expect.objectContaining({
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'X-CSRF-Token': 'session-csrf' },
      }),
    );
    await apiFetch('/api/conversations', { headers: { Accept: 'application/json' } });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/conversations',
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    );
  });

  it('INV-16: preserves an explicit CSRF header and header casing', async () => {
    setSessionCsrfToken('module-token');
    await apiFetch('/api/conversations', {
      method: 'DELETE',
      headers: { Accept: 'application/json', 'X-CSRF-Token': 'explicit-token' },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations',
      expect.objectContaining({
        headers: { Accept: 'application/json', 'X-CSRF-Token': 'explicit-token' },
      }),
    );
  });

  it('INV-17: protected 401 clears the token and notifies once; public login 401 does not', async () => {
    const listener = vi.fn();
    window.addEventListener(UNAUTHENTICATED_EVENT, listener);
    setSessionCsrfToken('session-csrf');
    fetchMock.mockResolvedValue({ status: 401 } as Response);
    await apiFetch('/api/conversations');
    expect(listener).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValue({ status: 200 } as Response);
    await apiFetch('/api/conversations', { method: 'POST', body: '{}' });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/conversations',
      expect.objectContaining({ headers: {} }),
    );
    setSessionCsrfToken('session-csrf');
    fetchMock.mockResolvedValue({ status: 401 } as Response);
    await apiFetch('/api/auth/login', { method: 'POST', body: '{}' });
    expect(listener).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValue({ status: 200 } as Response);
    await apiFetch('/api/conversations', { method: 'POST', body: '{}' });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/conversations',
      expect.objectContaining({ headers: { 'X-CSRF-Token': 'session-csrf' } }),
    );
    window.removeEventListener(UNAUTHENTICATED_EVENT, listener);
  });
});
