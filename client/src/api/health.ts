import type { ApiErrorBody } from '@shared/errors';
import { isHealthResponse, type HealthResponse } from '@shared/health';

import { apiFetch } from './fetch';

/** Works across browser/jsdom realms where DOMException may not extend Error. */
export function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
  );
}

/** An HTTP error response, distinct from a fetch/network rejection. */
export class HealthHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HealthHttpError';
    this.status = status;
  }
}

/** A fetch rejection, without browser-dependent error text. */
export class HealthNetworkError extends Error {
  constructor() {
    super('Network request failed');
    this.name = 'HealthNetworkError';
  }
}

/** Malformed JSON or a success body that does not match HealthResponse. */
export class HealthResponseError extends Error {
  constructor() {
    super('Invalid health response');
    this.name = 'HealthResponseError';
  }
}

/**
 * Calls GET /api/health on the same origin (the Vite dev server proxies
 * /api to Express). HTTP failures throw HealthHttpError carrying a safe
 * canonical API message when one is present. Fetch rejections throw
 * HealthNetworkError (except aborts). Success bodies are parsed as unknown
 * and validated before they can reach the UI as HealthResponse values.
 */
export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  let response: Response;
  try {
    response = await apiFetch('/api/health', {
      signal,
      headers: { Accept: 'application/json' },
    });
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    throw new HealthNetworkError();
  }

  if (!response.ok) {
    let message = `The server returned HTTP ${response.status}.`;
    try {
      const body = (await response.json()) as ApiErrorBody;
      if (typeof body.error?.message === 'string') {
        message = body.error.message;
      }
    } catch {
      // Non-JSON error body: keep the status-based message.
    }
    throw new HealthHttpError(response.status, message);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HealthResponseError();
  }
  if (!isHealthResponse(body)) {
    throw new HealthResponseError();
  }
  return body;
}
