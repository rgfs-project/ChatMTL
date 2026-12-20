// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PublicUser, SessionResponse } from '@shared/auth';

import App from './App';
import AuthProvider from './auth/AuthProvider';
import { apiFetch, setSessionCsrfToken } from './api/fetch';

vi.mock('./ConversationPanel', () => ({ default: () => <div>Private conversations</div> }));
vi.mock('./HealthStatus', () => ({ default: () => <div>Health</div> }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const USER: PublicUser = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'alice',
  role: 'admin',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  setSessionCsrfToken(null);
});

afterEach(() => {
  cleanup();
  setSessionCsrfToken(null);
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

function session(
  state: 'authenticated' | 'unauthenticated',
  mode: 'open' | 'closed',
  token = 'csrf-one',
): SessionResponse {
  return state === 'authenticated'
    ? { state, user: USER, csrfToken: token, registrationMode: mode }
    : { state, user: null, csrfToken: null, registrationMode: mode };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function renderApp() {
  return render(
    <AuthProvider>
      <App />
    </AuthProvider>,
  );
}

describe('client authentication flow', () => {
  it('renders no auth-dependent UI while state is unknown', async () => {
    const initial = deferred<Response>();
    fetchMock.mockReturnValueOnce(initial.promise);
    renderApp();
    expect(screen.getByText('Checking authentication…')).toBeTruthy();
    expect(screen.queryByText('Private conversations')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Log in' })).toBeNull();
    await act(async () => {
      initial.resolve(jsonResponse(session('authenticated', 'open')));
      await initial.promise;
    });
    expect(await screen.findByText('Private conversations')).toBeTruthy();
  });

  it('shows registration only when the server reports open mode', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(session('unauthenticated', 'closed')));
    renderApp();
    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Register' })).toBeNull();
    cleanup();
    fetchMock.mockResolvedValueOnce(jsonResponse(session('unauthenticated', 'open')));
    renderApp();
    expect(await screen.findByRole('button', { name: 'Register' })).toBeTruthy();
  });

  it('registers without implicitly authenticating and returns to login', async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/session') {
        return Promise.resolve(jsonResponse(session('unauthenticated', 'open')));
      }
      if (url === '/api/auth/register') {
        return Promise.resolve(jsonResponse({ user: USER, registrationMode: 'open' }, 201));
      }
      return Promise.resolve(
        jsonResponse({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404),
      );
    });
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: 'Register' }));
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Account created. Log in to continue.')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Log in' })).toBeTruthy();
    expect(screen.queryByText('Private conversations')).toBeNull();
    const request = fetchMock.mock.calls.find(([url]) => url === '/api/auth/register')?.[1];
    expect(JSON.parse(String(request?.body))).toEqual({ username: 'alice', password: 'secret' });
  });

  it('logs in, rotates CSRF on password change, and logs out with the new token', async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/session') {
        return Promise.resolve(jsonResponse(session('unauthenticated', 'open')));
      }
      if (url === '/api/auth/login') {
        return Promise.resolve(jsonResponse(session('authenticated', 'open', 'csrf-one')));
      }
      if (url === '/api/auth/password') {
        return Promise.resolve(jsonResponse(session('authenticated', 'open', 'csrf-two')));
      }
      if (url === '/api/auth/logout') return Promise.resolve(jsonResponse(null, 204));
      return Promise.resolve(
        jsonResponse({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404),
      );
    });
    renderApp();
    fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'old' } });
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByText('Private conversations')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old' } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update password' }));
    expect(await screen.findByText('Password changed. Other sessions were revoked.')).toBeTruthy();
    const passwordRequest = fetchMock.mock.calls.find(([url]) => url === '/api/auth/password')?.[1];
    expect(passwordRequest?.headers).toMatchObject({ 'X-CSRF-Token': 'csrf-one' });

    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeTruthy();
    const logoutRequest = fetchMock.mock.calls.find(([url]) => url === '/api/auth/logout')?.[1];
    expect(logoutRequest?.headers).toMatchObject({ 'X-CSRF-Token': 'csrf-two' });
    expect(screen.queryByText('Private conversations')).toBeNull();
  });

  it('returns to login when a protected request reports a revoked session', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(session('authenticated', 'open')));
    renderApp();
    expect(await screen.findByText('Private conversations')).toBeTruthy();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: () =>
        Promise.resolve({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } }),
    } as Response);
    await act(async () => {
      await apiFetch('/api/conversations');
    });
    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeTruthy();
    expect(screen.queryByText('Private conversations')).toBeNull();
  });
});
