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
  /**
   * Send outcome for user messages. 'failed' = the server definitively
   * rejected the send (HTTP error status). 'unconfirmed' = the outcome is
   * unknown (lost/invalid response); the server may have accepted it, so
   * retry requires an explicit informed confirmation. Both are excluded
   * from later request history.
   */
  sendState?: 'failed' | 'unconfirmed';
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

/**
 * Model-list failures use model-specific copy: a models error must never
 * read as a missing generation (the generation 404 copy above).
 */
function safeModelsErrorMessage(error: unknown): string {
  if (error instanceof GenerationHttpError) {
    return error.message;
  }
  if (error instanceof GenerationNetworkError) {
    return 'Cannot connect to the server to load models. Make sure the server is running, then retry.';
  }
  if (error instanceof GenerationResponseError) {
    return 'The server returned an invalid model list. Retry.';
  }
  return 'The model list could not be loaded. Retry.';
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
  // True when an initial restore is in flight on mount (distinct from having
  // no active generation); retries set it in the click handler.
  const [restoring, setRestoring] = useState(() => storedGenerationId() !== null);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [modelsAttempt, setModelsAttempt] = useState(0);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  /** Message id whose unconfirmed retry is armed for explicit confirmation. */
  const [confirmRetryId, setConfirmRetryId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const messagesRef = useRef<ChatMessage[]>([]);
  const snapshotRef = useRef<GenerationSnapshot | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const startControllerRef = useRef<AbortController | null>(null);
  const restoreControllerRef = useRef<AbortController | null>(null);
  const fatalControllerRef = useRef<AbortController | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  /** Synchronous re-entry guard; state alone updates too late for rapid Enter. */
  const startingRef = useRef(false);
  /**
   * Ownership epoch. Every submit/restore increments it; async continuations
   * verify it before any state or stream transition so a stale response can
   * never overwrite newer client state.
   */
  const operationRef = useRef(0);
  /**
   * Stream-operation epoch. Every connect/cancel/unmount increments it and
   * aborts any in-flight fatal-verification GET, so an older verification can
   * never overwrite newer snapshots (e.g. resurrect STREAMING after CANCELLED).
   */
  const streamOperationRef = useRef(0);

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

  const markAssistantFailed = useCallback(
    (assistantMessageId: string) => {
      replaceMessages((current) =>
        current.map((message) =>
          message.id === assistantMessageId && message.role === 'assistant'
            ? { ...message, state: GenerationState.FAILED }
            : message,
        ),
      );
    },
    [replaceMessages],
  );

  /**
   * Advances the stream-operation epoch and aborts any in-flight fatal
   * verification. Called before every terminal/state apply and on every new
   * stream operation, so older async work can never overwrite newer state.
   */
  const fenceStreamWork = useCallback(() => {
    streamOperationRef.current += 1;
    fatalControllerRef.current?.abort();
    fatalControllerRef.current = null;
  }, []);

  /**
   * Shared missing-generation cleanup for fatal-GET 404 and cancel-404:
   * forget the stored id, clear active id/snapshot/connection, mark the
   * stale assistant message failed, and restore a usable composer state.
   */
  const clearMissingGeneration = useCallback(
    (id: string) => {
      forgetGenerationId();
      const stale = snapshotRef.current;
      activeIdRef.current = null;
      setActiveId(null);
      snapshotRef.current = null;
      setSnapshot(null);
      setConnection('idle');
      if (stale !== null && stale.generationId === id) {
        markAssistantFailed(stale.assistantMessageId);
      }
      setError('This generation is no longer available. You can send a new message.');
    },
    [markAssistantFailed],
  );

  /**
   * A permanently closed stream (EventSource CLOSED, e.g. the server answered
   * 404 for an evicted/missing generation) is fatal, not transient: verify
   * the record before choosing state. The verification GET carries its own
   * abort controller and is fenced by both epochs, so Reconnect, Cancel,
   * submit, or unmount invalidate it mid-flight and a stale verification can
   * never overwrite newer snapshots. Missing records are forgotten and the
   * panel returns to a usable state instead of reconnecting forever.
   */
  const handleFatalStreamClosure = useCallback(
    (id: string) => {
      const epoch = operationRef.current;
      const streamEpoch = streamOperationRef.current;
      const controller = new AbortController();
      fatalControllerRef.current?.abort();
      fatalControllerRef.current = controller;
      const owned = () =>
        operationRef.current === epoch &&
        streamOperationRef.current === streamEpoch &&
        activeIdRef.current === id;
      void (async () => {
        try {
          const fresh = await fetchGeneration(id, controller.signal);
          if (!owned()) return;
          applySnapshot(fresh);
          if (isTerminalGenerationState(fresh.state)) {
            setConnection('closed');
            return;
          }
          // The record is still active but its stream closed permanently:
          // observation can resume manually via Reconnect.
          setConnection('closed');
          setError('The generation stream closed unexpectedly. Use Reconnect to keep watching it.');
        } catch (requestError: unknown) {
          if (!owned()) return;
          if (isAbortError(requestError)) return;
          if (requestError instanceof GenerationHttpError && requestError.status === 404) {
            clearMissingGeneration(id);
            return;
          }
          // Non-404 verification failure: the generation's current status is
          // unknown; the status line says so explicitly (see statusText).
          setConnection('closed');
          setError(safeErrorMessage(requestError));
        } finally {
          if (fatalControllerRef.current === controller) {
            fatalControllerRef.current = null;
          }
        }
      })();
    },
    [applySnapshot, clearMissingGeneration],
  );

  const connect = useCallback(
    (id: string) => {
      // A new stream operation owns observation now: fence and abort any
      // in-flight fatal verification so it cannot overwrite newer state.
      fenceStreamWork();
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
      // Ownership requires BOTH the generation id and this exact EventSource
      // instance: after a same-id Reconnect, the old source's events are
      // stale even though the id matches.
      const isCurrent = () => activeIdRef.current === id && eventSourceRef.current === source;
      const closeSource = () => {
        source.close();
        if (eventSourceRef.current === source) eventSourceRef.current = null;
      };
      const applyEventSnapshot = (data: string) => {
        if (!isCurrent()) return;
        try {
          const next = parseSnapshotData(data);
          // A terminal snapshot is the newest evidence: fence older in-flight
          // work (e.g. a verification GET) before applying it.
          if (isTerminalGenerationState(next.state)) {
            fenceStreamWork();
          }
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
        if (source.readyState === EventSource.CLOSED) {
          // Fatal closure: EventSource will not retry (e.g. HTTP 404 for a
          // missing generation). Verify the record instead of showing
          // "reconnecting" forever with a disabled composer.
          setConnection('closed');
          closeSource();
          handleFatalStreamClosure(id);
          return;
        }
        // Transient failure: EventSource reconnects itself. This is
        // observation only; never cancel.
        setConnection('reconnecting');
      };
    },
    [applySnapshot, fenceStreamWork, handleFatalStreamClosure],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchModels(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setModelsState({ kind: 'ready', models: result.models });
        setModel((current) => current || result.models[0]?.id || '');
      })
      .catch((requestError: unknown) => {
        if (isAbortError(requestError)) return;
        setModelsState({ kind: 'error', message: safeModelsErrorMessage(requestError) });
      });
    return () => controller.abort();
  }, [modelsAttempt]);

  useEffect(() => {
    const id = storedGenerationId();
    if (id === null) return;
    const epoch = ++operationRef.current;
    const controller = new AbortController();
    restoreControllerRef.current = controller;
    fetchGeneration(id, controller.signal)
      .then((restored) => {
        // Ownership check: a newer send or restore invalidated this one, so
        // a late restore can never overwrite newer generation state.
        if (controller.signal.aborted || operationRef.current !== epoch) return;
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
        if (isAbortError(requestError) || operationRef.current !== epoch) return;
        if (requestError instanceof GenerationHttpError && requestError.status === 404) {
          forgetGenerationId();
          setError('This generation is no longer available. You can send a new message.');
          return;
        }
        // Transient restore failure: offer a direct retry.
        setRestoreFailed(true);
        setError(safeErrorMessage(requestError));
      })
      .finally(() => {
        if (operationRef.current === epoch) {
          setRestoring(false);
        }
        if (restoreControllerRef.current === controller) {
          restoreControllerRef.current = null;
        }
      });
    return () => {
      controller.abort();
      if (restoreControllerRef.current === controller) {
        restoreControllerRef.current = null;
      }
    };
  }, [applySnapshot, connect, restoreAttempt]);

  useEffect(() => {
    return () => {
      // Unmount fences every in-flight operation and aborts their requests.
      operationRef.current += 1;
      fenceStreamWork();
      startControllerRef.current?.abort();
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
    };
  }, [fenceStreamWork]);

  const running =
    activeId !== null &&
    snapshot !== null &&
    snapshot.generationId === activeId &&
    !isTerminalGenerationState(snapshot.state);

  const submit = async () => {
    const content = composer.trim();
    if (
      content.length === 0 ||
      model.length === 0 ||
      modelsState.kind !== 'ready' ||
      startingRef.current ||
      running ||
      cancelling
    ) {
      return;
    }
    // A new send owns the panel now: invalidate and abort any in-flight
    // restore or fatal verification so a late response can never overwrite
    // this generation, close its stream, or retarget Cancel.
    operationRef.current += 1;
    const epoch = operationRef.current;
    restoreControllerRef.current?.abort();
    restoreControllerRef.current = null;
    fatalControllerRef.current?.abort();
    fatalControllerRef.current = null;
    setRestoring(false);
    setRestoreFailed(false);
    setConfirmRetryId(null);

    const userMessage: ChatMessage = {
      id: `user-${++localMessageCounter}`,
      role: 'user',
      content,
      reasoning: '',
    };
    const requestMessages = [...messagesRef.current, userMessage]
      .filter((message) => message.sendState === undefined)
      .filter((message) => message.role !== 'assistant' || message.content.length > 0)
      .map((message) => ({ role: message.role, content: message.content }));
    replaceMessages((current) => [...current, userMessage]);
    setComposer('');
    setError(null);
    startingRef.current = true;
    setStarting(true);
    const controller = new AbortController();
    startControllerRef.current = controller;

    try {
      const created = await startGeneration(model, requestMessages, controller.signal);
      if (controller.signal.aborted || operationRef.current !== epoch) return;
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
      if (operationRef.current !== epoch) return;
      if (!isAbortError(requestError)) {
        // Distinguish a definite rejection (the server answered with an error
        // status) from an unknown outcome (the response was lost or invalid,
        // so the server may have accepted the generation). Both stay visible
        // and excluded from later history; only definite rejections get a
        // one-click retry — unconfirmed sends require informed confirmation.
        const sendState = requestError instanceof GenerationHttpError ? 'failed' : 'unconfirmed';
        replaceMessages((current) =>
          current.map((message) =>
            message.id === userMessage.id ? { ...message, sendState } : message,
          ),
        );
        setError(
          sendState === 'failed'
            ? safeErrorMessage(requestError)
            : 'Send unconfirmed: the response was lost or invalid, so the server may have accepted this message. Retrying may duplicate it.',
        );
      }
    } finally {
      if (startControllerRef.current === controller) {
        startControllerRef.current = null;
        startingRef.current = false;
        setStarting(false);
      }
    }
  };

  /**
   * Explicit retry for a failed send: the draft returns to the composer.
   * 'unconfirmed' sends (outcome unknown, possible server-side acceptance)
   * require a second confirming click so retry is never blind.
   */
  const retryFailedMessage = (message: ChatMessage) => {
    if (composer.length > 0 || starting || running || cancelling) return;
    if (message.sendState === 'unconfirmed' && confirmRetryId !== message.id) {
      setConfirmRetryId(message.id);
      return;
    }
    setConfirmRetryId(null);
    replaceMessages((current) => current.filter((item) => item.id !== message.id));
    setComposer(message.content);
    setError(null);
    composerRef.current?.focus();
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
    // Cancel is a newer stream operation: fence and abort any in-flight
    // fatal verification so it cannot resurrect a pre-cancel snapshot.
    fenceStreamWork();
    setCancelling(true);
    setError(null);
    try {
      const next = await cancelGeneration(id);
      if (activeIdRef.current !== id) return;
      // Re-fence immediately before applying: the current source may have
      // emitted CLOSED during the await and started a new verification GET;
      // without this, its older STREAMING snapshot could overwrite CANCELLED.
      fenceStreamWork();
      applySnapshot(next);
      setConnection('closed');
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
    } catch (requestError: unknown) {
      if (isAbortError(requestError) || activeIdRef.current !== id) return;
      if (requestError instanceof GenerationHttpError && requestError.status === 404) {
        // The record was evicted/missing: same cleanup as fatal-GET 404.
        fenceStreamWork();
        eventSourceRef.current?.close();
        eventSourceRef.current = null;
        clearMissingGeneration(id);
        return;
      }
      setError(safeErrorMessage(requestError));
    } finally {
      setCancelling(false);
    }
  };

  const statusText = (() => {
    if (starting) return 'Starting generation…';
    if (cancelling) return 'Cancelling generation…';
    // Initial restore is distinct from having no active generation.
    if (restoring) return 'Restoring generation…';
    if (activeId === null) return 'No active generation.';
    if (snapshot === null) return 'Restoring generation…';
    if (isTerminalGenerationState(snapshot.state)) return terminalLabel(snapshot.state);
    if (connection === 'reconnecting') return 'Connection lost. Reconnecting…';
    if (connection === 'connecting') return 'Connecting to generation…';
    // A permanently closed stream over a non-terminal snapshot means the
    // current status is unknown — never claim "streaming".
    if (connection === 'closed') {
      return 'Stream closed. Generation status unknown. Use Reconnect to check.';
    }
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
        {modelsState.kind === 'error' && (
          <button
            type="button"
            className="button"
            onClick={() => {
              setModelsState({ kind: 'loading' });
              setModelsAttempt((attempt) => attempt + 1);
            }}
          >
            Retry models
          </button>
        )}
      </div>

      <div className="generation-status" role="status" aria-live="polite" aria-atomic="true">
        {statusText}
      </div>
      <div className="generation-error" role="alert" aria-live="assertive" aria-atomic="true">
        {error !== null && <p className="status-error">{error}</p>}
        {modelsState.kind === 'error' && <p className="status-error">{modelsState.message}</p>}
        {restoreFailed && activeId === null && (
          <button
            type="button"
            className="button"
            disabled={starting || running || cancelling}
            onClick={() => {
              setError(null);
              setRestoring(true);
              setRestoreFailed(false);
              setRestoreAttempt((attempt) => attempt + 1);
            }}
          >
            Retry restore
          </button>
        )}
      </div>

      <div className="transcript" role="log" aria-live="polite" aria-relevant="additions text">
        {messages.length === 0 && <p className="empty-state">Where should we begin?</p>}
        {messages.map((message) =>
          message.role === 'user' ? (
            <article key={message.id} className="user-message">
              <p>{message.content}</p>
              {message.sendState !== undefined && (
                <>
                  <p className="meta message-status">
                    {message.sendState === 'failed' ? 'Not sent' : 'Send unconfirmed'}
                  </p>
                  {message.sendState === 'unconfirmed' && (
                    <p className="meta">The server may have accepted this message.</p>
                  )}
                  <button
                    type="button"
                    className="button"
                    disabled={composer.length > 0 || starting || running || cancelling}
                    onClick={() => retryFailedMessage(message)}
                  >
                    {message.sendState === 'unconfirmed' && confirmRetryId === message.id
                      ? 'Confirm retry — may duplicate'
                      : 'Retry'}
                  </button>
                </>
              )}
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
          ref={composerRef}
          value={composer}
          onChange={(event) => setComposer(event.target.value)}
          onKeyDown={handleComposerKeyDown}
          placeholder="Send a message..."
          rows={3}
          /* The composer stays editable while a generation runs ("can you
             type yet?"); submission is guarded in submit() instead of
             disabling the focused textarea and dropping focus. */
        />
        <div className="composer-actions">
          {/* aria-disabled (not disabled) keeps the focused button focusable;
              the action guards in submit()/handleCancel() enforce the state. */}
          <button
            type="submit"
            className="button primary-button"
            aria-disabled={
              composer.trim().length === 0 || modelUnavailable || starting || running || cancelling
            }
          >
            Send
          </button>
          <button
            type="button"
            className="button"
            aria-disabled={!running || cancelling}
            onClick={() => void handleCancel()}
          >
            Cancel
          </button>
          <button
            type="button"
            className="button"
            aria-disabled={activeId === null || starting}
            onClick={() => {
              if (activeIdRef.current === null || startingRef.current) return;
              connect(activeIdRef.current);
            }}
          >
            Reconnect
          </button>
        </div>
      </form>
    </section>
  );
}
