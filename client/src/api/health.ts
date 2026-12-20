import type { ApiErrorBody } from '@shared/errors';
import type { HealthResponse } from '@shared/health';

/**
 * Calls GET /api/health on the same origin (the Vite dev server proxies
 * /api to Express). Failures throw an Error carrying the canonical API
 * error message when one is present.
 */
export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const response = await fetch('/api/health', {
    signal,
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    let message = `Request failed with status ${response.status}`;
    try {
      const body = (await response.json()) as ApiErrorBody;
      if (typeof body.error?.message === 'string') {
        message = body.error.message;
      }
    } catch {
      // Non-JSON error body: keep the status-based message.
    }
    throw new Error(message);
  }

  return (await response.json()) as HealthResponse;
}
