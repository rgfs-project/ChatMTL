import { useCallback, useEffect, useState } from 'react';

import type { HealthResponse } from '@shared/health';

import { fetchHealth } from './api/health';

type HealthState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; health: HealthResponse };

export default function App() {
  const [state, setState] = useState<HealthState>({ kind: 'loading' });

  // State updates happen only in promise callbacks, never synchronously
  // inside an effect (react-hooks/set-state-in-effect).
  const applyResult = useCallback((request: Promise<HealthResponse>) => {
    request
      .then((health) => setState({ kind: 'ready', health }))
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') {
          return;
        }
        setState({
          kind: 'error',
          message: error instanceof Error ? error.message : 'Unknown error',
        });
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
        {state.kind === 'loading' && <p role="status">Checking server status…</p>}

        {state.kind === 'error' && (
          <div role="alert">
            <p className="status-line status-error">Cannot reach the server.</p>
            <p className="meta">{state.message}</p>
          </div>
        )}

        {state.kind === 'ready' && (
          <div role="status">
            <p className="status-line status-ok">Server is ok.</p>
            <p className="meta">Version {state.health.version}</p>
          </div>
        )}

        <button type="button" className="button" onClick={handleRecheck}>
          Check again
        </button>
      </section>
    </main>
  );
}
