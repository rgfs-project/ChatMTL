import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';

import type {
  ConversationBlock,
  ConversationDetail,
  ConversationSummary,
} from '@shared/conversation';
import {
  GenerationState,
  isTerminalGenerationState,
  type GenerationSnapshot,
  type ModelInfo,
  type ProviderModelGroup,
} from '@shared/generation';

import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  renameConversation,
} from './api/conversations';
import {
  cancelGeneration,
  fetchModelCatalog,
  GenerationHttpError,
  generationStreamUrl,
  parseDeltaData,
  parseSnapshotData,
  startProviderGeneration,
} from './api/generations';
import { isAbortError } from './api/health';

function errorMessage(error: unknown): string {
  if (error instanceof GenerationHttpError) return error.message;
  if (isAbortError(error)) return '';
  return 'The request could not be completed. Check the server and try again.';
}

interface ModelSelection {
  providerId?: string;
  modelId: string;
}

function encodePair(selection: ModelSelection): string {
  return JSON.stringify([selection.providerId ?? null, selection.modelId]);
}

function decodePair(value: string): ModelSelection | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [providerId, modelId] = parsed as [unknown, unknown];
    if (typeof modelId !== 'string' || modelId.length === 0) return null;
    if (providerId === null) return { modelId };
    if (typeof providerId !== 'string' || providerId.length === 0) return null;
    return { providerId, modelId };
  } catch {
    return null;
  }
}

function BlockView({ block }: { block: ConversationBlock }) {
  if (block.type === 'reasoning') {
    return (
      <details className="reasoning">
        <summary>Reasoning</summary>
        <div>{block.body}</div>
      </details>
    );
  }
  if (block.type === 'tool') {
    return (
      <article className="tool-message" data-block-type="tool">
        <p className="meta">
          Tool: {block.name} ({block.status})
        </p>
        <div>{block.body}</div>
      </article>
    );
  }
  return (
    <article className={`${block.type}-message`} data-block-type={block.type}>
      <div>{block.body}</div>
      {block.type === 'assistant' && <p className="meta">{block.status}</p>}
    </article>
  );
}

/** Minimal Phase 3 conversation management and canonical-chat UI. */
export default function ConversationPanel() {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelGroups, setModelGroups] = useState<ProviderModelGroup[]>([]);
  const [selection, setSelection] = useState<ModelSelection | null>(null);
  const [composer, setComposer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('Loading conversations…');
  const [live, setLive] = useState<GenerationSnapshot | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const operationRef = useRef(0);
  const sendingRef = useRef(false);
  const unconfirmedRef = useRef(false);
  const sourceRef = useRef<EventSource | null>(null);
  const activeRef = useRef<string | null>(null);
  const selectedRef = useRef<string | null>(null);

  const closeSource = () => {
    sourceRef.current?.close();
    sourceRef.current = null;
  };

  const refreshList = async (preferredId?: string) => {
    const result = await listConversations();
    setConversations(result.conversations);
    const nextId = preferredId ?? selectedRef.current;
    if (nextId === null || !result.conversations.some((item) => item.id === nextId)) {
      const first = result.conversations[0];
      if (first && preferredId === undefined) await openConversation(first.id);
      else if (!first) {
        selectedRef.current = null;
        setSelectedId(null);
        setDetail(null);
      }
    }
    return result;
  };

  const openConversation = async (id: string) => {
    const epoch = ++operationRef.current;
    closeSource();
    sendingRef.current = false;
    unconfirmedRef.current = false;
    activeRef.current = null;
    setBusy(false);
    setActiveId(null);
    setLive(null);
    setUnconfirmed(false);
    try {
      const next = await getConversation(id);
      if (operationRef.current !== epoch) return;
      selectedRef.current = id;
      setSelectedId(id);
      setDetail(next);
      setTitleDraft(next.title);
      setError(null);
      setStatus('Conversation loaded.');
    } catch (requestError) {
      if (operationRef.current !== epoch || isAbortError(requestError)) return;
      setError(errorMessage(requestError));
      setStatus('Conversation could not be loaded.');
    }
  };

  const refreshDetail = async (id: string) => {
    const next = await getConversation(id);
    if (selectedRef.current === id) {
      setDetail(next);
      setTitleDraft(next.title);
    }
    return next;
  };

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const [list, modelResult] = await Promise.all([listConversations(), fetchModelCatalog()]);
        if (!mounted) return;
        setConversations(list.conversations);
        if ('providers' in modelResult) {
          setModelGroups(modelResult.providers);
          setModels([]);
          const first = modelResult.providers.find((group) => group.models.length > 0);
          const firstModel = first?.models[0];
          setSelection(
            (current) =>
              current ??
              (first !== undefined && firstModel !== undefined
                ? { providerId: first.providerId, modelId: firstModel.id }
                : null),
          );
        } else {
          setModels(modelResult.models);
          setModelGroups([]);
          const firstModel = modelResult.models[0];
          setSelection((current) => current ?? (firstModel ? { modelId: firstModel.id } : null));
        }
        setStatus('Ready.');
        const first = list.conversations[0];
        if (first) await openConversation(first.id);
      } catch (requestError) {
        if (mounted && !isAbortError(requestError)) {
          setError(errorMessage(requestError));
          setStatus('Unavailable.');
        }
      }
    })();
    return () => {
      mounted = false;
      operationRef.current += 1;
      closeSource();
    };
    // Mount-only initial load; subsequent opens are explicit user actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const created = await createConversation();
      await refreshList(created.id);
      await openConversation(created.id);
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const rename = async () => {
    const id = selectedRef.current;
    if (id === null || titleDraft.length === 0) return;
    setBusy(true);
    try {
      const next = await renameConversation(id, titleDraft);
      setDetail(next);
      setConversations((current) =>
        current.map((item) =>
          item.id === id ? { ...item, title: next.title, updatedAt: next.updatedAt } : item,
        ),
      );
      setStatus('Conversation renamed.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    operationRef.current += 1;
    sendingRef.current = false;
    unconfirmedRef.current = false;
    setUnconfirmed(false);
    setBusy(true);
    setError(null);
    try {
      await deleteConversation(id);
      if (selectedRef.current === id) {
        closeSource();
        activeRef.current = null;
        setActiveId(null);
        setLive(null);
        selectedRef.current = null;
        setSelectedId(null);
        setDetail(null);
      }
      await refreshList();
      setStatus('Conversation deleted.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const observe = (id: string) => {
    closeSource();
    if (typeof EventSource === 'undefined') {
      setError('This browser does not support Server-Sent Events.');
      return;
    }
    const source = new EventSource(generationStreamUrl(id));
    sourceRef.current = source;
    const current = () => sourceRef.current === source && activeRef.current === id;
    const applySnapshot = (next: GenerationSnapshot) => {
      if (!current()) return;
      setLive(next);
      if (isTerminalGenerationState(next.state)) {
        setStatus(
          next.state === GenerationState.COMPLETED
            ? 'Generation completed.'
            : `Generation ${next.state}.`,
        );
        activeRef.current = null;
        setActiveId(null);
        setLive(null);
        closeSource();
        const selected = selectedRef.current;
        if (selected !== null) {
          void refreshDetail(selected).catch((requestError: unknown) => {
            setError(errorMessage(requestError));
          });
        }
      }
    };
    source.addEventListener('snapshot', (event) => {
      try {
        applySnapshot(parseSnapshotData((event as MessageEvent<string>).data));
      } catch {
        setError('The server returned an invalid stream event.');
      }
    });
    source.addEventListener('content', (event) => {
      if (!current()) return;
      try {
        const { delta } = parseDeltaData((event as MessageEvent<string>).data);
        setLive((previous) =>
          previous === null
            ? previous
            : {
                ...previous,
                content: previous.content + delta,
                state: GenerationState.STREAMING,
                terminalStatus: null,
              },
        );
      } catch {
        setError('The server returned an invalid stream event.');
      }
    });
    source.addEventListener('reasoning', (event) => {
      if (!current()) return;
      try {
        const { delta } = parseDeltaData((event as MessageEvent<string>).data);
        setLive((previous) =>
          previous === null
            ? previous
            : {
                ...previous,
                reasoning: previous.reasoning + delta,
                state: GenerationState.STREAMING,
                terminalStatus: null,
              },
        );
      } catch {
        setError('The server returned an invalid stream event.');
      }
    });
    source.addEventListener('terminal', (event) => {
      try {
        applySnapshot(parseSnapshotData((event as MessageEvent<string>).data));
      } catch {
        setError('The server returned an invalid stream event.');
      }
    });
    source.onerror = () => {
      if (current() && source.readyState === EventSource.CLOSED) {
        setStatus('Stream closed. Generation status unknown; reload the conversation.');
      }
    };
  };

  const send = async () => {
    const id = selectedRef.current;
    const content = composer;
    const selected = selection;
    if (
      id === null ||
      selected === null ||
      content.trim().length === 0 ||
      busy ||
      sendingRef.current ||
      unconfirmedRef.current ||
      activeRef.current !== null
    )
      return;
    const epoch = ++operationRef.current;
    sendingRef.current = true;
    unconfirmedRef.current = false;
    setBusy(true);
    setError(null);
    setUnconfirmed(false);
    setComposer('');
    setStatus('Sending…');
    try {
      const created = await startProviderGeneration(
        id,
        selected.providerId,
        selected.modelId,
        content,
      );
      if (operationRef.current !== epoch) return;
      activeRef.current = created.generationId;
      setActiveId(created.generationId);
      setLive({
        generationId: created.generationId,
        assistantMessageId: created.assistantMessageId,
        model: selected.modelId,
        ...(selected.providerId !== undefined ? { providerId: selected.providerId } : {}),
        state: GenerationState.PENDING,
        content: '',
        reasoning: '',
        terminalStatus: null,
      });
      await refreshDetail(id);
      setStatus('Generation accepted.');
      observe(created.generationId);
    } catch (requestError) {
      if (operationRef.current !== epoch || isAbortError(requestError)) return;
      if (
        requestError instanceof GenerationHttpError &&
        requestError.details?.persistence === 'user-appended'
      ) {
        unconfirmedRef.current = true;
        setUnconfirmed(true);
        setError(
          'The message was saved, but generation was not accepted. Reload before trying again; do not duplicate it.',
        );
        await refreshDetail(id).catch(() => undefined);
      } else if (requestError instanceof GenerationHttpError) {
        setComposer(content);
        setError(errorMessage(requestError));
      } else {
        unconfirmedRef.current = true;
        setUnconfirmed(true);
        setError(
          'Send unconfirmed. Reload the conversation before any retry; the server may have accepted it.',
        );
      }
      setStatus('Send was not accepted.');
    } finally {
      if (operationRef.current === epoch) {
        sendingRef.current = false;
        setBusy(false);
      }
    }
  };

  const cancel = async () => {
    const id = activeRef.current;
    if (id === null) return;
    setBusy(true);
    try {
      await cancelGeneration(id);
      activeRef.current = null;
      setActiveId(null);
      setLive(null);
      closeSource();
      if (selectedRef.current) await refreshDetail(selectedRef.current);
      setStatus('Generation cancelled.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void send();
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <section className="conversation-panel" aria-label="Conversations">
      <aside className="conversation-sidebar" aria-label="Conversation list">
        <button type="button" className="button" onClick={() => void create()} aria-disabled={busy}>
          New conversation
        </button>
        <ul>
          {conversations.map((conversation) => (
            <li key={conversation.id}>
              <button type="button" onClick={() => void openConversation(conversation.id)}>
                {conversation.title}
                {conversation.malformed ? ' (malformed)' : ''}
              </button>
              <button
                type="button"
                className="button"
                onClick={() => void remove(conversation.id)}
                aria-label={`Delete ${conversation.title}`}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <div className="conversation-main">
        {detail !== null && (
          <div className="conversation-actions">
            <label htmlFor="conversation-title">Title</label>
            <input
              id="conversation-title"
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
            />
            <button
              type="button"
              className="button"
              onClick={() => void rename()}
              aria-disabled={busy}
            >
              Rename
            </button>
            <button
              type="button"
              className="button"
              onClick={() => void remove(detail.id)}
              aria-disabled={busy}
            >
              Delete conversation
            </button>
          </div>
        )}
        <div className="generation-status" role="status" aria-live="polite">
          {status}
        </div>
        <div className="generation-error" role="alert" aria-live="assertive">
          {error !== null && <p className="status-error">{error}</p>}
          {unconfirmed && <p>No automatic retry will be sent.</p>}
        </div>
        <div className="transcript" role="log" aria-live="polite">
          {detail === null && <p className="empty-state">Select or create a conversation.</p>}
          {detail?.messages.map((block) => (
            <BlockView key={`${block.type}-${block.id}`} block={block} />
          ))}
          {live !== null && (
            <article
              className="assistant-message"
              data-generation-id={activeId ?? live.generationId}
            >
              {live.reasoning.length > 0 && (
                <details className="reasoning">
                  <summary>Reasoning</summary>
                  <div>{live.reasoning}</div>
                </details>
              )}
              <div>{live.content}</div>
              <p className="meta">{live.state}</p>
            </article>
          )}
        </div>
        <form className="composer" onSubmit={submit}>
          <label htmlFor="conversation-model">Model</label>
          <select
            id="conversation-model"
            value={
              selection === null
                ? ''
                : modelGroups.length > 0
                  ? encodePair(selection)
                  : selection.modelId
            }
            onChange={(event) => {
              if (modelGroups.length === 0) {
                setSelection(
                  event.target.value.length > 0 ? { modelId: event.target.value } : null,
                );
              } else {
                setSelection(decodePair(event.target.value));
              }
            }}
          >
            {models.length === 0 && modelGroups.every((group) => group.models.length === 0) && (
              <option value="">No models available</option>
            )}
            {modelGroups.length === 0 &&
              models.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.id}
                </option>
              ))}
            {modelGroups.map((group) => (
              <optgroup
                key={group.providerId}
                label={`${group.providerName} — ${group.status}${group.stale ? ' (stale)' : ''}`}
              >
                {group.models.map((item) => (
                  <option
                    key={item.id}
                    value={encodePair({ providerId: group.providerId, modelId: item.id })}
                  >
                    {item.id}
                    {group.stale ? ' (stale)' : ''}
                  </option>
                ))}
                {group.models.length === 0 && (
                  <option value="" disabled>
                    {group.status === 'unavailable'
                      ? 'Provider unavailable'
                      : group.status === 'disabled'
                        ? 'Provider disabled'
                        : 'No models available'}
                  </option>
                )}
              </optgroup>
            ))}
          </select>
          <label htmlFor="conversation-composer">Message</label>
          <textarea
            id="conversation-composer"
            value={composer}
            onChange={(event) => setComposer(event.target.value)}
            onKeyDown={keyDown}
            rows={3}
          />
          <div className="composer-actions">
            <button
              type="submit"
              className="button primary-button"
              aria-disabled={
                busy ||
                unconfirmed ||
                activeId !== null ||
                selectedId === null ||
                selection === null ||
                composer.trim().length === 0
              }
            >
              Send
            </button>
            <button
              type="button"
              className="button"
              onClick={() => void cancel()}
              aria-disabled={activeId === null || busy}
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
