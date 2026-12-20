import { useCallback, useEffect, useState } from 'react';

import type { HealthResponse } from '@shared/health';

import { fetchHealth, HealthHttpError, HealthNetworkError, isAbortError } from './api/health';

type HealthState =
  | { kind: 'loading' }
  | { kind: 'error'; reason: 'network' | 'response' }
  | { kind: 'error'; reason: 'http'; message: string }
  | { kind: 'ready'; health: HealthResponse };

export default function App() {
  const [state, setState] = useState<HealthState>({ kind: 'loading' });

  // State updates happen only in promise callbacks, never synchronously
  // inside an effect (react-hooks/set-state-in-effect).
  const applyResult = useCallback((request: Promise<HealthResponse>) => {
    request
      .then((health) => setState({ kind: 'ready', health }))
      .catch((error: unknown) => {
        if (isAbortError(error)) {
          return;
        }
        if (error instanceof HealthHttpError) {
          setState({ kind: 'error', reason: 'http', message: error.message });
          return;
        }
        if (error instanceof HealthNetworkError) {
          setState({ kind: 'error', reason: 'network' });
          return;
        }
        setState({ kind: 'error', reason: 'response' });
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    applyResult(fetchHealth(controller.signal));
    return () => controller.abort();
  }, [applyResult]);

  const handleRecheck = () => {
    setState({ kind: 'loading' });
    applyResult(fetchHealth());
  };

  return (
    <main className="page">
      <h1 className="title">ChatDS</h1>
      <p className="subtitle">Self-hosted chat with canonical Markdown storage.</p>

      <section aria-label="Server status" className="status">
        <div role="status" aria-live="polite" aria-atomic="true">
          {state.kind === 'loading' && <p>Checking server status…</p>}

          {state.kind === 'ready' && (
            <>
              <p className="status-line status-ok">Server is running.</p>
              <p className="meta">Version {state.health.version}</p>
            </>
          )}
        </div>

        <div role="alert" aria-live="assertive" aria-atomic="true">
          {state.kind === 'error' && (
            <>
              <p className="status-line status-error">
                {state.reason === 'network'
                  ? 'Cannot connect to the server.'
                  : state.reason === 'http'
                    ? 'The server returned an error.'
                    : 'The server returned an invalid response.'}
              </p>
              {state.reason === 'network' && (
                <p className="meta">Make sure the server is running, then select Check again.</p>
              )}
              {state.reason === 'http' && <p className="meta">{state.message}</p>}
              {state.reason !== 'network' && <p className="meta">Select Check again to retry.</p>}
            </>
          )}
        </div>

        <button type="button" className="button" onClick={handleRecheck}>
          Check again
        </button>
      </section>
    </main>
  );
}
