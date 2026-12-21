import { ErrorCode } from '@shared/errors';
import { createModelInfo, type ModelInfo } from '@shared/generation';

import { MAX_TIMER_MS, type ProviderSettings } from '../config';
import { ProviderCancelledError, ProviderError, normalizeProviderError } from './errors';
import { createGuardedFetch } from './guarded-fetch';
import {
  DEFAULT_SSRF_POLICY,
  validateProviderBaseUrl,
  type ProviderDnsResolver,
  type SsrfPolicy,
} from './ssrf';
import {
  serializeProviderChatRequest,
  type Provider,
  type ProviderChatRequest,
  type ProviderStreamCallbacks,
} from './types';

/**
 * Hard bound (in UTF-8 wire bytes) for one parsing batch of complete SSE
 * lines, one buffered data event, and the unparsed leftover buffer.
 */
const MAX_PROVIDER_EVENT_BYTES = 1_000_000;
const MAX_MODELS_RESPONSE_BYTES = 1_000_000;

/** UTF-8 wire-byte length: bounds count transmitted bytes, not UTF-16 code units. */
function wireBytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

export interface LlamaCppProviderOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  defaultContextTokens?: number;
  maxOutputTokens?: number;
  /** Test-only injection; production uses the DNS-pinning guarded transport. */
  fetchImpl?: typeof fetch;
  ssrfPolicy?: SsrfPolicy;
  resolveDns?: ProviderDnsResolver;
}

interface ParsedChunk {
  content: string;
  reasoning: string;
  finishReason: string | null;
  done: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

function validModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !hasControlCharacters(value)
  );
}

function optionalContextLength(record: Record<string, unknown>): number | undefined {
  const value = record.contextLength ?? record.context_length ?? record.n_ctx;
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  }
  return value;
}

function parseModelsPayload(payload: unknown): ModelInfo[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  }
  const models: ModelInfo[] = [];
  const ids = new Set<string>();
  for (const value of payload.data) {
    if (!isRecord(value) || !validModelId(value.id)) {
      throw new ProviderError(ErrorCode.PROVIDER_ERROR);
    }
    if (ids.has(value.id)) {
      throw new ProviderError(ErrorCode.PROVIDER_ERROR);
    }
    ids.add(value.id);
    models.push(createModelInfo(value.id, optionalContextLength(value)));
  }
  return models;
}

function parseChunkPayload(data: string): ParsedChunk {
  if (data === '[DONE]') {
    return { content: '', reasoning: '', finishReason: null, done: true };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  }
  if (!isRecord(payload)) {
    throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  }

  // llama.cpp/OpenAI-compatible servers can send a final usage/timings-only
  // chunk. It is metadata for the probe, not content for the browser.
  if (!Array.isArray(payload.choices)) {
    if (isRecord(payload.usage) || isRecord(payload.timings)) {
      return { content: '', reasoning: '', finishReason: null, done: false };
    }
    throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  }
  if (payload.choices.length === 0) {
    if (isRecord(payload.usage) || isRecord(payload.timings)) {
      return { content: '', reasoning: '', finishReason: null, done: false };
    }
    throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  }

  const choice: unknown = payload.choices[0];
  if (!isRecord(choice) || !isRecord(choice.delta)) {
    throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  }
  const delta = choice.delta;
  if (
    (delta.content !== undefined && delta.content !== null && typeof delta.content !== 'string') ||
    (delta.reasoning_content !== undefined &&
      delta.reasoning_content !== null &&
      typeof delta.reasoning_content !== 'string')
  ) {
    throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  }
  if (
    choice.finish_reason !== undefined &&
    choice.finish_reason !== null &&
    typeof choice.finish_reason !== 'string'
  ) {
    throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  }

  return {
    content: typeof delta.content === 'string' ? delta.content : '',
    reasoning: typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '',
    finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
    done: false,
  };
}

/**
 * Reads an upstream JSON body with a hard byte bound so an oversized or
 * endless response cannot grow memory without limit. The reader is cancelled
 * on every exit path that did not consume the body to EOF.
 */
async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  if (response.body === null) {
    throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  }
  const reader = response.body.getReader();
  let completed = false;
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const result = await reader.read();
      if (result.done) {
        completed = true;
        break;
      }
      size += result.value.byteLength;
      if (size > maxBytes) {
        throw new ProviderError(ErrorCode.PROVIDER_ERROR);
      }
      chunks.push(result.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch {
      throw new ProviderError(ErrorCode.PROVIDER_ERROR);
    }
  } finally {
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // The upstream may already have closed; cancellation is best-effort.
      }
    }
    reader.releaseLock();
  }
}

/**
 * Reads an upstream SSE body without ever exposing its raw events to callers.
 * The callback returns true for a terminal chunk or [DONE], allowing the
 * reader to stop cleanly. Exceptional exits (malformed JSON/shape/size cap)
 * cancel the reader so the upstream socket is not left streaming.
 */
async function consumeProviderSse(
  response: Response,
  onData: (data: string) => boolean,
): Promise<void> {
  if (response.body === null) {
    throw new ProviderError(ErrorCode.PROVIDER_ERROR);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  let dataSize = 0;
  let stopped = false;
  // Wire bytes of complete lines parsed in the current batch (reset per
  // consumeBuffer call). Every complete line counts before it is handled or
  // discarded; only bytes after an already honored terminal event are exempt.
  let parsedBytes = 0;

  const dispatch = (): boolean => {
    if (dataLines.length === 0) return false;
    const data = dataLines.join('\n');
    dataLines = [];
    dataSize = 0;
    return onData(data);
  };

  const consumeLine = (line: string, terminatorBytes: number): boolean => {
    // `line` is the complete line content WITHOUT its terminator;
    // terminatorBytes is that terminator's actual wire length: 2 for CRLF,
    // 1 for LF, 0 for an unterminated EOF line. Account every complete line
    // BEFORE handling or discarding it — comments, event:/id:/retry:/
    // unknown fields, and blank separators included — so an oversized
    // non-data line cannot bypass the cap, and a later valid terminal cannot
    // retroactively clean an earlier oversized line. Only bytes after an
    // already honored terminal event are exempt. All accounting is in UTF-8
    // wire bytes and includes the exact terminator length, so CRLF lines
    // count 2 terminator bytes and an EOF line counts 0 (no phantom byte).
    parsedBytes += wireBytes(line) + terminatorBytes;
    if (parsedBytes > MAX_PROVIDER_EVENT_BYTES) {
      throw new ProviderError(ErrorCode.PROVIDER_ERROR);
    }
    const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (normalized === '') return dispatch();
    if (normalized.startsWith(':')) return false;
    if (normalized.startsWith('data:')) {
      let value = normalized.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      dataLines.push(value);
      dataSize += wireBytes(value) + terminatorBytes;
      if (dataSize > MAX_PROVIDER_EVENT_BYTES) {
        throw new ProviderError(ErrorCode.PROVIDER_ERROR);
      }
    }
    return false;
  };

  const consumeBuffer = (final = false): boolean => {
    // One parsing batch per call: the counter resets per batch so endless
    // valid chunks stay bounded by the request deadline rather than by a
    // cumulative byte cap.
    parsedBytes = 0;
    let newlineIndex: number;
    while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
      const raw = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      // A trailing \r belongs to the terminator, not the line content:
      // CRLF counts 2 terminator bytes, LF counts 1.
      const crlf = raw.endsWith('\r');
      if (consumeLine(crlf ? raw.slice(0, -1) : raw, crlf ? 2 : 1)) return true;
    }
    if (final && buffer.length > 0) {
      const line = buffer;
      buffer = '';
      // Unterminated EOF line: zero terminator bytes are added.
      if (consumeLine(line, 0)) return true;
    }
    if (final && dataLines.length > 0) return dispatch();
    return false;
  };

  let completed = false;
  try {
    while (!stopped) {
      const result = await reader.read();
      if (result.done) {
        buffer += decoder.decode();
        stopped = consumeBuffer(true);
        completed = true;
        break;
      }
      buffer += decoder.decode(result.value, { stream: true });
      // Complete events are parsed incrementally first; the byte bound applies
      // only to the unparsed leftover. A single coalesced read whose valid
      // terminal event is followed by oversized late lines is honored (reading
      // stops at the terminal event and every later byte in the read is
      // ignored) instead of being rejected before the terminal event is seen.
      // Every complete line counts toward the per-batch bound in consumeLine
      // before it is handled or discarded, so oversized comments and other
      // non-data fields cannot bypass the cap; oversized individual data
      // events still fail via the per-event data bound, and an unbounded
      // leftover (no newline) still fails here. All accounting is in UTF-8
      // wire bytes.
      stopped = consumeBuffer();
      if (!stopped && wireBytes(buffer) > MAX_PROVIDER_EVENT_BYTES) {
        throw new ProviderError(ErrorCode.PROVIDER_ERROR);
      }
    }
    if (stopped && !completed) {
      try {
        await reader.cancel();
      } catch {
        // The upstream may already have closed; cancellation is best-effort.
      }
    }
  } catch (error) {
    // Exceptional exit (malformed JSON/shape/size cap): close the upstream
    // reader so the socket is not left streaming in the background, then
    // preserve the original safe error category.
    try {
      await reader.cancel();
    } catch {
      // Cancellation is best-effort; the original error wins.
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** OpenAI-compatible llama.cpp provider; all credentials stay in this server module. */
export class LlamaCppProvider implements Provider {
  readonly defaultContextTokens: number;
  readonly maxOutputTokens: number;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly controllers = new Map<string, AbortController>();

  constructor(options: LlamaCppProviderOptions | ProviderSettings) {
    const ssrfPolicy =
      ('ssrfPolicy' in options ? options.ssrfPolicy : undefined) ?? DEFAULT_SSRF_POLICY;
    let baseUrl: string;
    try {
      // Keep the exact normalized URL that was validated; never concatenate a
      // raw spelling whose parser interpretation could differ at request time.
      baseUrl = validateProviderBaseUrl(options.baseUrl, ssrfPolicy).href.replace(/\/+$/, '');
    } catch {
      throw new TypeError('Invalid llama.cpp base URL');
    }
    this.baseUrl = baseUrl;
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.defaultContextTokens = options.defaultContextTokens ?? 4_096;
    this.maxOutputTokens = options.maxOutputTokens ?? 2_048;
    const fetchImpl = 'fetchImpl' in options ? options.fetchImpl : undefined;
    const resolveDns = 'resolveDns' in options ? options.resolveDns : undefined;
    this.fetchImpl = fetchImpl ?? createGuardedFetch({ policy: ssrfPolicy, resolveDns });
    if (
      !Number.isInteger(this.timeoutMs) ||
      this.timeoutMs <= 0 ||
      this.timeoutMs > MAX_TIMER_MS ||
      !Number.isInteger(this.defaultContextTokens) ||
      this.defaultContextTokens <= 0 ||
      !Number.isInteger(this.maxOutputTokens) ||
      this.maxOutputTokens <= 0
    ) {
      throw new TypeError('Invalid llama.cpp provider limits');
    }
  }

  private endpoint(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private headers(accept: string): Record<string, string> {
    const headers: Record<string, string> = { Accept: accept };
    if (this.apiKey !== undefined) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  private timeout(onTimeout: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(onTimeout, this.timeoutMs);
    timer.unref?.();
    return timer;
  }

  async listModels(): Promise<ModelInfo[]> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = this.timeout(() => {
      timedOut = true;
      controller.abort();
    });
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.endpoint('/v1/models'), {
          method: 'GET',
          headers: this.headers('application/json'),
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) throw new ProviderError(ErrorCode.PROVIDER_TIMEOUT);
        if (controller.signal.aborted) throw new ProviderCancelledError();
        if (error instanceof ProviderError) throw error;
        throw new ProviderError(ErrorCode.PROVIDER_UNAVAILABLE);
      }
      if (!response.ok) {
        try {
          await response.body?.cancel();
        } catch {
          // Do not read or retain an upstream error body.
        }
        throw new ProviderError(ErrorCode.PROVIDER_ERROR);
      }
      let payload: unknown;
      try {
        payload = await readBoundedJson(response, MAX_MODELS_RESPONSE_BYTES);
      } catch (error) {
        // The deadline stays active through body consumption: a timeout while
        // the body is still streaming is PROVIDER_TIMEOUT, not a generic
        // provider error. Size-cap/parse failures keep their own category.
        if (timedOut) throw new ProviderError(ErrorCode.PROVIDER_TIMEOUT);
        if (controller.signal.aborted) throw new ProviderCancelledError();
        throw error;
      }
      return parseModelsPayload(payload);
    } catch (error) {
      throw normalizeProviderError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async streamChat(
    request: ProviderChatRequest,
    callbacks: ProviderStreamCallbacks,
  ): Promise<void> {
    if (this.controllers.has(request.requestId)) {
      throw new ProviderError(ErrorCode.PROVIDER_ERROR);
    }
    const controller = new AbortController();
    this.controllers.set(request.requestId, controller);
    let timedOut = false;
    let terminalSeen = false;
    const timer = this.timeout(() => {
      timedOut = true;
      controller.abort();
    });
    const externalSignal = request.signal;
    const abortFromServer = () => controller.abort();
    if (externalSignal?.aborted) {
      clearTimeout(timer);
      this.controllers.delete(request.requestId);
      throw new ProviderCancelledError();
    }
    externalSignal?.addEventListener('abort', abortFromServer, { once: true });

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.endpoint('/v1/chat/completions'), {
          method: 'POST',
          headers: {
            ...this.headers('text/event-stream'),
            'Content-Type': 'application/json',
          },
          body: serializeProviderChatRequest(request),
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) throw new ProviderError(ErrorCode.PROVIDER_TIMEOUT);
        if (controller.signal.aborted) throw new ProviderCancelledError();
        if (error instanceof ProviderError) throw error;
        throw new ProviderError(ErrorCode.PROVIDER_UNAVAILABLE);
      }

      if (!response.ok) {
        try {
          await response.body?.cancel();
        } catch {
          // Never consume an upstream error body into an API-facing error.
        }
        throw new ProviderError(ErrorCode.PROVIDER_ERROR);
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.toLowerCase().includes('text/event-stream')) {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore body cancellation failures.
        }
        throw new ProviderError(ErrorCode.PROVIDER_ERROR);
      }

      try {
        await consumeProviderSse(response, (data) => {
          const chunk = parseChunkPayload(data);
          if (chunk.done) {
            terminalSeen = true;
            return true;
          }
          if (chunk.reasoning.length > 0) {
            callbacks.onReasoning(chunk.reasoning);
          }
          if (chunk.content.length > 0) {
            callbacks.onContent(chunk.content);
          }
          if (chunk.finishReason !== null) {
            // The terminal chunk's own delta is delivered above, then reading
            // stops: late chunks cannot alter content, and a server that
            // holds the stream open after finishing cannot turn a clean
            // finish into a timeout waiting for [DONE]/EOF.
            terminalSeen = true;
            return true;
          }
          return false;
        });
      } catch (error) {
        if (timedOut) throw new ProviderError(ErrorCode.PROVIDER_TIMEOUT);
        if (controller.signal.aborted) throw new ProviderCancelledError();
        // Exceptional exit: tear down the upstream request so its socket
        // closes, while the original safe error category is preserved below.
        controller.abort();
        throw normalizeProviderError(error);
      }
      if (!terminalSeen) {
        throw new ProviderError(ErrorCode.PROVIDER_ERROR);
      }
    } catch (error) {
      throw normalizeProviderError(error);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', abortFromServer);
      this.controllers.delete(request.requestId);
    }
  }

  async cancel(requestId: string): Promise<void> {
    const controller = this.controllers.get(requestId);
    if (controller !== undefined && !controller.signal.aborted) {
      controller.abort();
    }
  }
}
