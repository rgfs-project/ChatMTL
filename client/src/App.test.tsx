// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from './App';

// React 19 requires this flag when rendering inside act() in tests.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: () => Promise.resolve(body) } as unknown as Response;
}

describe('App health status UI', () => {
  it('shows the loading state, then the health result with its version', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'ok', version: '0.1.0' }));

    render(<App />);

    expect(screen.getByRole('status').textContent).toContain('Checking server status');
    expect(await screen.findByText('Server is ok.')).toBeTruthy();
    expect(screen.getByText('Version 0.1.0')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/health',
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    );
  });

  it('shows the error state with the canonical API error message', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: { code: 'INTERNAL', message: 'Internal server error' } }, false, 500),
    );

    render(<App />);

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('Cannot reach the server.')).toBeTruthy();
    expect(screen.getByText('Internal server error')).toBeTruthy();
  });

  it('rechecks on demand via the Check again button', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ error: { code: 'INTERNAL', message: 'Internal server error' } }, false, 500),
      )
      .mockResolvedValueOnce(jsonResponse({ status: 'ok', version: '0.1.0' }));

    render(<App />);
    expect(await screen.findByRole('alert')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));

    expect(await screen.findByText('Server is ok.')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
