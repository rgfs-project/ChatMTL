// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import HealthStatus from './HealthStatus';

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('HealthStatus health status UI', () => {
  it('shows the loading state, then the health result with its version', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'ok', version: '0.1.0' }));

    render(<HealthStatus />);

    expect(screen.getByRole('status').textContent).toContain('Checking server status');
    expect(await screen.findByText('Server is running.')).toBeTruthy();
    expect(screen.getByText('Version 0.1.0')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/health',
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    );
  });

  it('keeps live-region containers persistent while async content changes', async () => {
    const initialRequest = deferred<Response>();
    const recheckRequest = deferred<Response>();
    fetchMock
      .mockReturnValueOnce(initialRequest.promise)
      .mockReturnValueOnce(recheckRequest.promise);

    render(<HealthStatus />);

    const statusRegion = screen.getByRole('status');
    const alertRegion = screen.getByRole('alert');
    expect(statusRegion.textContent).toContain('Checking server status');
    expect(alertRegion.textContent).toBe('');

    await act(async () => {
      initialRequest.resolve(jsonResponse({ status: 'ok', version: '0.1.0' }));
      await initialRequest.promise;
    });

    expect(await screen.findByText('Server is running.')).toBeTruthy();
    expect(screen.getByRole('status')).toBe(statusRegion);
    expect(screen.getByRole('alert')).toBe(alertRegion);
    expect(statusRegion.textContent).toContain('Version 0.1.0');
    expect(alertRegion.textContent).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(screen.getByRole('status')).toBe(statusRegion);
    expect(screen.getByRole('alert')).toBe(alertRegion);
    expect(statusRegion.textContent).toContain('Checking server status');

    await act(async () => {
      recheckRequest.reject(new TypeError('browser-specific network detail'));
      await recheckRequest.promise.catch(() => undefined);
    });

    expect(await screen.findByText('Cannot connect to the server.')).toBeTruthy();
    expect(screen.getByRole('status')).toBe(statusRegion);
    expect(screen.getByRole('alert')).toBe(alertRegion);
    expect(statusRegion.textContent).toBe('');
    expect(alertRegion.textContent).toContain('Make sure the server is running');
    expect(alertRegion.textContent).not.toContain('browser-specific network detail');
  });

  it('distinguishes an HTTP error from a network failure', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: { code: 'INTERNAL', message: 'Internal server error' } }, false, 500),
    );

    render(<HealthStatus />);

    expect(await screen.findByText('The server returned an error.')).toBeTruthy();
    expect(screen.getByText('Internal server error')).toBeTruthy();
    expect(screen.getByText('Select Check again to retry.')).toBeTruthy();
    expect(screen.queryByText('Cannot connect to the server.')).toBeNull();
  });

  it('shows actionable network guidance without raw browser error text', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    render(<HealthStatus />);

    expect(await screen.findByText('Cannot connect to the server.')).toBeTruthy();
    expect(
      screen.getByText('Make sure the server is running, then select Check again.'),
    ).toBeTruthy();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    expect(screen.queryByText('The server returned an error.')).toBeNull();
  });

  it.each([
    ['null', null],
    ['missing fields', {}],
    ['a missing version', { status: 'ok' }],
    ['a missing status', { version: '0.1.0' }],
    ['a wrong version type', { status: 'ok', version: 42 }],
    ['a wrong status type', { status: 200, version: '0.1.0' }],
    ['the wrong status', { status: 'error', version: '0.1.0' }],
    ['an extra field', { status: 'ok', version: '0.1.0', extra: true }],
  ])('shows the safe invalid-response state for %s', async (_label, body) => {
    fetchMock.mockResolvedValue(jsonResponse(body));

    render(<HealthStatus />);

    expect(await screen.findByText('The server returned an invalid response.')).toBeTruthy();
    expect(screen.getByText('Select Check again to retry.')).toBeTruthy();
    expect(screen.queryByText('Server is running.')).toBeNull();
    expect(screen.queryByText(/Version/)).toBeNull();
    expect(screen.queryByText('Cannot connect to the server.')).toBeNull();
  });

  it('does not misreport malformed JSON as a network failure', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.reject(new SyntaxError('Unexpected token <')),
    } as unknown as Response);

    render(<HealthStatus />);

    expect(await screen.findByText('The server returned an invalid response.')).toBeTruthy();
    expect(screen.getByText('Select Check again to retry.')).toBeTruthy();
    expect(screen.queryByText('Cannot connect to the server.')).toBeNull();
    expect(screen.queryByText('Unexpected token <')).toBeNull();
  });

  it('ignores aborted requests without replacing the persistent regions', async () => {
    fetchMock.mockRejectedValue(new DOMException('Aborted', 'AbortError'));

    render(<HealthStatus />);

    const statusRegion = screen.getByRole('status');
    const alertRegion = screen.getByRole('alert');
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole('status')).toBe(statusRegion);
    expect(screen.getByRole('alert')).toBe(alertRegion);
    expect(statusRegion.textContent).toContain('Checking server status');
    expect(alertRegion.textContent).toBe('');
    expect(screen.queryByText('Cannot connect to the server.')).toBeNull();
  });

  it('rechecks on demand via the Check again button', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ error: { code: 'INTERNAL', message: 'Internal server error' } }, false, 500),
      )
      .mockResolvedValueOnce(jsonResponse({ status: 'ok', version: '0.1.0' }));

    render(<HealthStatus />);
    expect(await screen.findByText('The server returned an error.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));

    expect(await screen.findByText('Server is running.')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
