import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';

import {
  GenerationState,
  isTerminalGenerationState,
  type GenerationSnapshot,
  type GenerationState as GenerationStateValue,
  type ModelInfo,
} from '@shared/generation';

import {
  cancelGeneration,
  fetchGeneration,
  fetchModels,
  GenerationHttpError,
  GenerationNetworkError,
  GenerationResponseError,
  generationStreamUrl,
  parseDeltaData,
  parseSnapshotData,
  startGeneration,
} from './api/generations';
import { isAbortError } from './api/health';

const STORAGE_KEY = 'chatds.phase2.generation';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning: string;
  state?: GenerationStateValue;
}

type ModelsState =
  { kind: 'loading' } | { kind: 'ready'; models: ModelInfo[] } | { kind: 'error'; message: string };

type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed';

let localMessageCounter = 0;

function storedGenerationId(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function rememberGenerationId(id: string): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Storage can be unavailable in hardened browsing contexts.
  }
}

function forgetGenerationId(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing else is required when storage is unavailable.
  }
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof GenerationHttpError) {
    if (error.status === 404) return 'This generation is no longer available.';
    return error.message;
  }
  if (error instanceof GenerationNetworkError) {
    return 'Cannot connect to the server. Make sure the server is running, then try again.';
  }
  if (error instanceof GenerationResponseError) {
    return 'The server returned an invalid response. Try again.';
  }
  return 'The request could not be completed. Try again.';
}

function terminalLabel(state: GenerationStateValue | undefined): string {
  switch (state) {
    case GenerationState.COMPLETED:
      return 'Completed';
    case GenerationState.CANCELLED:
      return 'Cancelled';
    case GenerationState.FAILED:
      return 'Generation failed';
    case GenerationState.TIMED_OUT:
      return 'Generation timed out';
    case GenerationState.PENDING:
      return 'Pending';
    case GenerationState.STREAMING:
      return 'Streaming';
    default:
      return '';
  }
}

/** Minimal Phase 2 chat: the server owns generation; this panel only observes it. */
export default function GenerationPanel() {
  const [modelsState, setModelsState] = useState<ModelsState>({ kind: 'loading' });
  const [model, setModel] = useState('');
  const [composer, setComposer] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [snapshot, setSnapshot] = useState<GenerationSnapshot | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [connection, setConnection] = useState<ConnectionState>('idle');
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const messagesRef = useRef<ChatMessage[]>([]);
  const snapshotRef = useRef<GenerationSnapshot | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const startControllerRef = useRef<AbortController | null>(null);

  const replaceMessages = useCallback((update: (current: ChatMessage[]) => ChatMessage[]) => {
    const next = update(messagesRef.current);
    messagesRef.current = next;
    setMessages(next);
  }, []);

  const applySnapshot = useCallback(
    (next: GenerationSnapshot) => {
      if (activeIdRef.current !== null && activeIdRef.current !== next.generationId) return;
      snapshotRef.current = next;
      setSnapshot(next);
      const assistant: ChatMessage = {
        id: next.assistantMessageId,
        role: 'assistant',
        content: next.content,
        reasoning: next.reasoning,
        state: next.state,
      };
      replaceMessages((current) => {
        const exists = current.some((message) => message.id === assistant.id);
        return exists
          ? current.map((message) => (message.id === assistant.id ? assistant : message))
          : [...current, assistant];
      });
    },
    [replaceMessages],
  );

  const connect = useCallback(
    (id: string) => {
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      if (typeof EventSource === 'undefined') {
        setConnection('closed');
        setError('This browser does not support Server-Sent Events. Use a current browser.');
        return;
      }

      setConnection('connecting');
      setError(null);
      let source: EventSource;
      try {
        source = new EventSource(generationStreamUrl(id));
      } catch {
        setConnection('closed');
        setError('Cannot open the generation stream. Try reconnecting.');
        return;
      }
      eventSourceRef.current = source;
      const isCurrent = () => activeIdRef.current === id;
      const closeSource = () => {
        source.close();
        if (eventSourceRef.current === source) eventSourceRef.current = null;
      };
      const applyEventSnapshot = (data: string) => {
        if (!isCurrent()) return;
        try {
          const next = parseSnapshotData(data);
          applySnapshot(next);
          if (isTerminalGenerationState(next.state)) {
            setConnection('closed');
            closeSource();
          }
        } catch {
          setError('The server returned an invalid stream event. Reconnect to try again.');
        }
      };

      source.addEventListener('snapshot', (event) => {
        applyEventSnapshot((event as MessageEvent<string>).data);
      });
      source.addEventListener('terminal', (event) => {
        applyEventSnapshot((event as MessageEvent<string>).data);
      });
      source.addEventListener('content', (event) => {
        if (!isCurrent()) return;
        try {
          const { delta } = parseDeltaData((event as MessageEvent<string>).data);
          const current = snapshotRef.current;
          if (
            current === null ||
            current.generationId !== id ||
            isTerminalGenerationState(current.state)
          ) {
            return;
          }
          applySnapshot({
            ...current,
            state: GenerationState.STREAMING,
            content: current.content + delta,
            terminalStatus: null,
          });
        } catch {
          setError('The server returned an invalid stream event. Reconnect to try again.');
        }
      });
      source.addEventListener('reasoning', (event) => {
        if (!isCurrent()) return;
        try {
          const { delta } = parseDeltaData((event as MessageEvent<string>).data);
          const current = snapshotRef.current;
          if (
            current === null ||
            current.generationId !== id ||
            isTerminalGenerationState(current.state)
          ) {
            return;
          }
          applySnapshot({
            ...current,
            state: GenerationState.STREAMING,
            reasoning: current.reasoning + delta,
            terminalStatus: null,
          });
        } catch {
          setError('The server returned an invalid stream event. Reconnect to try again.');
        }
      });
      source.onopen = () => {
        if (isCurrent()) setConnection('connected');
      };
      source.onerror = () => {
        if (!isCurrent()) return;
        const current = snapshotRef.current;
        if (current !== null && isTerminalGenerationState(current.state)) return;
        // EventSource reconnects itself. This is observation only; never cancel.
        setConnection('reconnecting');
      };
    },
    [applySnapshot],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchModels(controller.signal)
      .then((result) => {
        setModelsState({ kind: 'ready', models: result.models });
        setModel((current) => current || result.models[0]?.id || '');
      })
      .catch((requestError: unknown) => {
        if (isAbortError(requestError)) return;
        setModelsState({ kind: 'error', message: safeErrorMessage(requestError) });
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const id = storedGenerationId();
    if (id === null) return;
    const controller = new AbortController();
    fetchGeneration(id, controller.signal)
      .then((restored) => {
        if (controller.signal.aborted) return;
        activeIdRef.current = id;
        setActiveId(id);
        applySnapshot(restored);
        if (isTerminalGenerationState(restored.state)) {
          setConnection('closed');
        } else {
          connect(id);
        }
      })
      .catch((requestError: unknown) => {
        if (isAbortError(requestError)) return;
        if (requestError instanceof GenerationHttpError && requestError.status === 404) {
          forgetGenerationId();
        }
        setError(safeErrorMessage(requestError));
      });
    return () => controller.abort();
  }, [applySnapshot, connect]);

  useEffect(() => {
    return () => {
      startControllerRef.current?.abort();
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
    };
  }, []);

  const running =
    activeId !== null &&
    snapshot !== null &&
    snapshot.generationId === activeId &&
    !isTerminalGenerationState(snapshot.state);

  const submit = async () => {
    const content = composer.trim();
    if (content.length === 0 || model.length === 0 || starting || running || cancelling) return;
    const userMessage: ChatMessage = {
      id: `user-${++localMessageCounter}`,
      role: 'user',
      content,
      reasoning: '',
    };
    const requestMessages = [...messagesRef.current, userMessage]
      .filter((message) => message.role !== 'assistant' || message.content.length > 0)
      .map((message) => ({ role: message.role, content: message.content }));
    replaceMessages((current) => [...current, userMessage]);
    setComposer('');
    setError(null);
    setStarting(true);
    const controller = new AbortController();
    startControllerRef.current = controller;

    try {
      const created = await startGeneration(model, requestMessages, controller.signal);
      if (controller.signal.aborted) return;
      activeIdRef.current = created.generationId;
      setActiveId(created.generationId);
      rememberGenerationId(created.generationId);
      applySnapshot({
        generationId: created.generationId,
        assistantMessageId: created.assistantMessageId,
        model,
        state: GenerationState.PENDING,
        content: '',
        reasoning: '',
        terminalStatus: null,
      });
      connect(created.generationId);
    } catch (requestError: unknown) {
      if (!isAbortError(requestError)) setError(safeErrorMessage(requestError));
    } finally {
      if (startControllerRef.current === controller) {
        startControllerRef.current = null;
        setStarting(false);
      }
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit();
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  };

  const handleCancel = async () => {
    const id = activeIdRef.current;
    if (id === null || !running || cancelling) return;
    setCancelling(true);
    setError(null);
    try {
      const next = await cancelGeneration(id);
      if (activeIdRef.current !== id) return;
      applySnapshot(next);
      setConnection('closed');
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
    } catch (requestError: unknown) {
      if (!isAbortError(requestError)) setError(safeErrorMessage(requestError));
    } finally {
      setCancelling(false);
    }
  };

  const statusText = (() => {
    if (starting) return 'Starting generation…';
    if (cancelling) return 'Cancelling generation…';
    if (activeId === null) return 'No active generation.';
    if (snapshot === null) return 'Restoring generation…';
    if (isTerminalGenerationState(snapshot.state)) return terminalLabel(snapshot.state);
    if (connection === 'reconnecting') return 'Connection lost. Reconnecting…';
    if (connection === 'connecting') return 'Connecting to generation…';
    if (snapshot.state === GenerationState.PENDING) return 'Generation is pending.';
    return 'Generation is streaming.';
  })();

  const models = modelsState.kind === 'ready' ? modelsState.models : [];
  const modelUnavailable = modelsState.kind !== 'ready' || models.length === 0;

  return (
    <section aria-label="Chat" className="chat-panel">
      <div className="model-row">
        <label htmlFor="model-selector">Model</label>
        <select
          id="model-selector"
          value={model}
          onChange={(event) => setModel(event.target.value)}
          disabled={modelUnavailable || running || starting}
        >
          {modelsState.kind === 'loading' && <option value="">Loading models…</option>}
          {modelsState.kind === 'error' && <option value="">Models unavailable</option>}
          {modelsState.kind === 'ready' && models.length === 0 && (
            <option value="">No models available</option>
          )}
          {models.map((item) => (
            <option key={item.id} value={item.id}>
              {item.id}
            </option>
          ))}
        </select>
        {modelsState.kind === 'error' && <p className="meta">{modelsState.message}</p>}
      </div>

      <div className="generation-status" role="status" aria-live="polite" aria-atomic="true">
        {statusText}
      </div>
      <div className="generation-error" role="alert" aria-live="assertive" aria-atomic="true">
        {error !== null && <p className="status-error">{error}</p>}
      </div>

      <div className="transcript" role="log" aria-live="polite" aria-relevant="additions text">
        {messages.length === 0 && <p className="empty-state">Where should we begin?</p>}
        {messages.map((message) =>
          message.role === 'user' ? (
            <article key={message.id} className="user-message">
              <p>{message.content}</p>
            </article>
          ) : (
            <article key={message.id} className="assistant-message">
              {message.reasoning.length > 0 && (
                <details className="reasoning">
                  <summary>
                    {message.state === GenerationState.STREAMING && message.content.length === 0
                      ? 'Thinking'
                      : 'Reasoning'}
                  </summary>
                  <div className="reasoning-body">{message.reasoning}</div>
                </details>
              )}
              <div className="assistant-content">{message.content}</div>
              {message.state !== undefined && (
                <p className="meta message-status">{terminalLabel(message.state)}</p>
              )}
            </article>
          ),
        )}
      </div>

      <form className="composer" onSubmit={handleSubmit}>
        <label htmlFor="composer">Message</label>
        <textarea
          id="composer"
          value={composer}
          onChange={(event) => setComposer(event.target.value)}
          onKeyDown={handleComposerKeyDown}
          placeholder="Send a message..."
          rows={3}
          disabled={starting || running || cancelling}
        />
        <div className="composer-actions">
          <button
            type="submit"
            className="button primary-button"
            disabled={
              composer.trim().length === 0 || modelUnavailable || starting || running || cancelling
            }
          >
            Send
          </button>
          <button
            type="button"
            className="button"
            onClick={() => void handleCancel()}
            disabled={!running || cancelling}
          >
            Cancel
          </button>
          <button
            type="button"
            className="button"
            onClick={() => {
              if (activeIdRef.current !== null) connect(activeIdRef.current);
            }}
            disabled={activeId === null || starting}
          >
            Reconnect
          </button>
        </div>
      </form>
    </section>
  );
}
