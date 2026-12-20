import { writeFile } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';

import { format } from 'prettier';

import {
  ConfigError,
  loadConfig,
  loadDotEnvFile,
  resolveProviderSettings,
  type ProviderSettings,
} from '../server/src/config';

export type Status = 'verified' | 'UNVERIFIED';
export interface Observation {
  status: Status;
  detail: string;
}
export type Observations = Record<string, Observation>;

export interface StreamFacts {
  sawChunk: boolean;
  finishes: string[];
  finishesTruncated: boolean;
  sawUsage: boolean;
  sawTimings: boolean;
  sawFinalUsage: boolean;
  sawFinalTimings: boolean;
  sawReasoning: boolean;
  sawDone: boolean;
  /** True only when the stream reached a terminal chunk/[DONE] without timeout or truncation. */
  cleanFinish: boolean;
  /** Sanitized shape of the first observed chunk, for per-model aggregation. */
  firstShapeDetail: string;
  timedOut: boolean;
  truncated: boolean;
}

export interface StreamProbeResult {
  chunkShape: Observation;
  finish: Observation;
  usage: Observation;
  reasoning: Observation;
  /**
   * Explicit verified-negative evidence when the endpoint answered with an
   * HTTP error instead of a stream. Null when a 200 stream was received.
   * HTTP errors are never clean stream evidence for the principal rows.
   */
  httpError: Observation | null;
  facts: StreamFacts;
}

const notesPath = fileURLToPath(new URL('../docs/provider-notes.md', import.meta.url));
const UNKNOWN_MODEL = '__chatds_probe_unknown_model__';
/** Hard bound for any single upstream JSON read (models, props, errors). */
const MAX_PROBE_JSON_BYTES = 262_144;
/**
 * Hard bound (in UTF-8 wire bytes) for one parsing batch of complete SSE
 * lines, one buffered data event, and the unparsed leftover buffer.
 */
const MAX_PROBE_EVENT_BYTES = 1_000_000;

/** UTF-8 wire-byte length: bounds count transmitted bytes, not UTF-16 code units. */
function wireBytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}
/** How many sanitized chunk shapes are retained for the notes. */
const MAX_PROBE_RETAINED_SHAPES = 5;
/** Cap on distinct finish reasons retained per stream. */
const MAX_PROBE_FINISH_REASONS = 20;
/** Cap on models listed individually in aggregated notes. */
const MAX_PROBE_MODELS_REPORTED = 10;
/**
 * Cap on models actually probed, bounding sequential probe work and retained
 * results. Overflow models are reported explicitly as UNVERIFIED.
 */
const MAX_PROBE_MODELS_PROBED = 4;
/** Universal cap on any single note detail, with truncation reporting. */
const MAX_NOTE_DETAIL_CHARS = 2_000;

export function boundDetail(detail: string): string {
  return detail.length > MAX_NOTE_DETAIL_CHARS
    ? `${detail.slice(0, MAX_NOTE_DETAIL_CHARS)}…[truncated]`
    : detail;
}

function unverified(detail: string): Observation {
  return { status: 'UNVERIFIED', detail: boundDetail(detail) };
}

function verified(detail: string): Observation {
  return { status: 'verified', detail: boundDetail(detail) };
}

function emptyObservations(reason: string): Observations {
  const items = [
    'GET /v1/models response shape and model id format',
    'Streaming chunk shape and finish reasons',
    'Streaming finish reasons',
    'Final usage/timings chunk',
    'reasoning_content behavior',
    'Context length discovery (/props and router mode)',
    'Tokenize endpoint availability',
    'Authentication with LLAMA_API_KEY',
    'Authentication without LLAMA_API_KEY',
    'Unknown-model error response',
    'Oversized-prompt error response',
    'Multi-model discovery',
    'Multi-model/router behavior',
    'Streaming endpoint error responses',
  ];
  return Object.fromEntries(items.map((item) => [item, unverified(reason)]));
}

/**
 * Sanitizes any upstream-derived string before it reaches the Markdown notes:
 * control characters (including newlines) become spaces, length is bounded,
 * HTML metacharacters are entity-escaped (Markdown allows raw HTML), and
 * Markdown/table metacharacters are escaped so a malicious upstream value
 * (for example a finish_reason) cannot inject rows, links, formatting, or
 * raw HTML. `&` is escaped first so the entities themselves stay intact.
 */
export function sanitizeNoteField(value: unknown, maxLength = 120): string {
  const raw = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  const characters = [...raw];
  const cleaned = characters
    .slice(0, maxLength)
    .map((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127 ? ' ' : character;
    })
    .join('');
  const truncated = characters.length > maxLength ? '…' : '';
  return (
    cleaned
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('\\', '\\\\')
      .replaceAll('|', '\\|')
      .replaceAll('*', '\\*')
      .replaceAll('_', '\\_')
      .replaceAll('`', '\\`')
      .replaceAll('[', '\\[')
      .replaceAll(']', '\\]') + truncated
  );
}

function safeShape(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[depth-limited]';
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return {
      type: 'array',
      length: value.length,
      items: value.slice(0, 2).map((item) => safeShape(item, depth + 1)),
    };
  }
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const safeKey = /secret|token|password|authorization|cookie|api[-_]?key/i.test(key)
        ? '[redacted-field]'
        : key;
      result[safeKey] = safeShape(child, depth + 1);
    }
    return result;
  }
  return typeof value;
}

function cleanDetail(value: unknown): string {
  return sanitizeNoteField(value, 600);
}

interface PayloadRead {
  ok: boolean;
  value?: unknown;
}

/**
 * Reads an upstream JSON body with a hard byte bound. Overflow, network
 * failure, and invalid JSON all yield { ok: false }; the reader is cancelled
 * on every path that did not consume the body to EOF so nothing streams in
 * the background and memory stays bounded.
 */
async function readBoundedPayload(
  response: Response,
  maxBytes = MAX_PROBE_JSON_BYTES,
): Promise<PayloadRead> {
  if (response.body === null) return { ok: false };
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
      if (size > maxBytes) return { ok: false };
      chunks.push(result.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
    } catch {
      return { ok: false };
    }
  } catch {
    return { ok: false };
  } finally {
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // Best-effort: the peer may already have closed.
      }
    }
    reader.releaseLock();
  }
}

interface ProbeRequest {
  response?: Response;
  failure?: string;
  /**
   * Must be called once the response body has been consumed or abandoned.
   * The abort deadline stays active through body consumption (not just
   * headers), so a stalled body cannot hang the probe indefinitely.
   */
  release: () => void;
  timedOut: () => boolean;
}

async function request(
  settings: ProviderSettings,
  path: string,
  init: RequestInit = {},
  includeAuth = true,
): Promise<ProbeRequest> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, settings.timeoutMs);
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      clearTimeout(timer);
    }
  };
  try {
    const headers = new Headers(init.headers);
    headers.set('Accept', 'application/json');
    if (includeAuth && settings.apiKey !== undefined) {
      headers.set('Authorization', `Bearer ${settings.apiKey}`);
    }
    const response = await fetch(`${settings.baseUrl.replace(/\/+$/, '')}${path}`, {
      ...init,
      headers,
      signal: controller.signal,
    });
    return { response, release, timedOut: () => timedOut };
  } catch {
    release();
    return { failure: timedOut ? 'timeout' : 'unavailable', release, timedOut: () => timedOut };
  }
}

/** Reads the body within the request deadline, then releases the deadline. */
async function readBodyWithinDeadline(
  result: ProbeRequest,
  response: Response,
): Promise<PayloadRead> {
  try {
    return await readBoundedPayload(response);
  } finally {
    result.release();
  }
}

/** Detail suffix explaining why a body read failed, truthfully. */
function bodyReadFailure(result: ProbeRequest): string {
  if (result.timedOut()) return 'the request deadline expired while reading the body';
  return 'the body exceeded the probe read bound or was not valid JSON';
}

interface ModelSummary {
  id: string;
  contextLength: number | null;
}

function modelSummaries(payload: unknown): ModelSummary[] | null {
  if (typeof payload !== 'object' || payload === null || !('data' in payload)) return null;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const summaries: ModelSummary[] = [];
  for (const item of data) {
    if (typeof item !== 'object' || item === null || !('id' in item)) return null;
    const id = (item as { id?: unknown }).id;
    if (typeof id !== 'string' || id.length === 0) return null;
    const contextLength = (item as { context_length?: unknown }).context_length;
    summaries.push({
      id,
      contextLength: typeof contextLength === 'number' ? contextLength : null,
    });
  }
  return summaries;
}

async function probeModels(settings: ProviderSettings, includeAuth: boolean) {
  const result = await request(settings, '/v1/models', {}, includeAuth);
  if (result.response === undefined) {
    return { observation: unverified(`request ${result.failure ?? 'failed'}`), models: null };
  }
  const payload = await readBodyWithinDeadline(result, result.response);
  const models = payload.ok ? modelSummaries(payload.value) : null;
  const shape = payload.ok ? safeShape(payload.value) : undefined;
  if (!payload.ok) {
    // Verified requires a successfully read payload; the HTTP status alone
    // is preserved in the detail but the shape/list stays UNVERIFIED.
    return {
      observation: unverified(
        `HTTP ${result.response.status} observed but ${bodyReadFailure(result)}; model list UNVERIFIED`,
      ),
      models: null,
    };
  }
  if (!result.response.ok || models === null) {
    return {
      observation: verified(
        `HTTP ${result.response.status}; sanitized response shape ${cleanDetail(shape)}; usable model list not established`,
      ),
      models: null,
    };
  }
  return {
    observation: verified(
      `HTTP ${result.response.status}; data[] with ${models.length} non-empty string id(s), lengths ${models.map((model) => model.id.length).join(',')}; sanitized shape ${cleanDetail(shape)}`,
    ),
    models,
  };
}

async function probeProps(settings: ProviderSettings): Promise<Observation> {
  const result = await request(settings, '/props');
  if (result.response === undefined) return unverified(`request ${result.failure ?? 'failed'}`);
  const payload = await readBodyWithinDeadline(result, result.response);
  if (!payload.ok) {
    return unverified(
      `HTTP ${result.response.status} observed but ${bodyReadFailure(result)}; context discovery UNVERIFIED`,
    );
  }
  const shape = cleanDetail(safeShape(payload.value));
  if (!result.response.ok) {
    // A negative HTTP response is recorded as negative evidence only; it is
    // never verified context discovery.
    return unverified(
      `HTTP ${result.response.status}; negative evidence only (the endpoint did not serve props): sanitized shape ${shape}; context discovery UNVERIFIED`,
    );
  }
  const nCtx =
    typeof payload.value === 'object' && payload.value !== null && 'n_ctx' in payload.value
      ? (payload.value as { n_ctx?: unknown }).n_ctx
      : undefined;
  if (typeof nCtx !== 'number' || !Number.isFinite(nCtx)) {
    // HTTP success without the expected n_ctx field is not a context discovery.
    return unverified(
      `HTTP ${result.response.status}; n_ctx not discovered in sanitized shape ${shape}; context discovery UNVERIFIED`,
    );
  }
  // Match the provider contract: a context length must be a positive
  // integer. Zero, negative, and fractional values are negative evidence
  // only, never verified context discovery.
  if (!Number.isInteger(nCtx) || nCtx <= 0) {
    return unverified(
      `HTTP ${result.response.status}; n_ctx ${sanitizeNoteField(String(nCtx), 32)} is not a positive integer (negative evidence only); sanitized shape ${shape}; context discovery UNVERIFIED`,
    );
  }
  return verified(
    `HTTP ${result.response.status}; n_ctx number (${nCtx}); sanitized shape ${shape}`,
  );
}

async function probeTokenize(settings: ProviderSettings, path: string): Promise<Observation> {
  const result = await request(settings, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'probe' }),
  });
  if (result.response === undefined) return unverified(`request ${result.failure ?? 'failed'}`);
  const payload = await readBodyWithinDeadline(result, result.response);
  if (!payload.ok) {
    return unverified(
      `HTTP ${result.response.status} observed but ${bodyReadFailure(result)}; endpoint shape UNVERIFIED`,
    );
  }
  const shape = cleanDetail(safeShape(payload.value));
  if (!result.response.ok) {
    // A negative HTTP response (e.g. 404) is recorded as negative evidence
    // only; it is never verified tokenize availability.
    return unverified(
      `HTTP ${result.response.status}; negative evidence only (no tokenize endpoint at ${path}): sanitized shape ${shape}; tokenize availability UNVERIFIED`,
    );
  }
  // Expected llama.cpp shape: an object with a tokens array. Any other 200
  // payload is not evidence of tokenize availability.
  const tokens =
    typeof payload.value === 'object' && payload.value !== null && 'tokens' in payload.value
      ? (payload.value as { tokens?: unknown }).tokens
      : undefined;
  if (!Array.isArray(tokens)) {
    return unverified(
      `HTTP ${result.response.status}; unexpected payload shape ${shape}; expected an object with a tokens array; tokenize availability UNVERIFIED`,
    );
  }
  return verified(
    `HTTP ${result.response.status}; content-type ${sanitizeNoteField(result.response.headers.get('content-type') ?? 'unknown', 80)}; tokens array observed (${tokens.length} entries); sanitized shape ${shape}`,
  );
}

function emptyFacts(): StreamFacts {
  return {
    sawChunk: false,
    finishes: [],
    finishesTruncated: false,
    sawUsage: false,
    sawTimings: false,
    sawFinalUsage: false,
    sawFinalTimings: false,
    sawReasoning: false,
    sawDone: false,
    cleanFinish: false,
    firstShapeDetail: '',
    timedOut: false,
    truncated: false,
  };
}

/**
 * Probes one model's streaming behavior. Every note status is derived from
 * what was actually observed (facts.sawChunk and the sub-probe flags): a
 * closed port, an empty 200 stream, or a stream that never finishes yields
 * UNVERIFIED notes, never guessed "verified" ones.
 */
export async function probeStream(
  settings: ProviderSettings,
  model: string,
): Promise<StreamProbeResult> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, settings.timeoutMs);
  const headers = new Headers({
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
  });
  if (settings.apiKey !== undefined) headers.set('Authorization', `Bearer ${settings.apiKey}`);
  const facts = emptyFacts();
  const result: StreamProbeResult = {
    chunkShape: unverified('no valid streaming chunk observed'),
    finish: unverified('no streaming chunk observed; finish reasons UNVERIFIED'),
    usage: unverified('no streaming chunk observed; usage/timings behavior UNVERIFIED'),
    reasoning: unverified('no streaming chunk observed; reasoning_content behavior UNVERIFIED'),
    httpError: null,
    facts,
  };
  const shapes: unknown[] = [];
  const finishes = new Set<string>();

  const derive = () => {
    facts.finishes = [...finishes];
    // Clean completion means a terminal chunk or [DONE] was observed and the
    // read did not end early via timeout or the buffer bound. Verified stream
    // behavior claims require it; partial observations stay UNVERIFIED with
    // their observed evidence preserved in the detail.
    facts.cleanFinish = (facts.sawDone || finishes.size > 0) && !facts.timedOut && !facts.truncated;
    if (shapes.length > 0) {
      facts.firstShapeDetail = cleanDetail(shapes[0]);
    }
    if (!facts.sawChunk) {
      if (facts.timedOut) {
        result.chunkShape = unverified('stream timed out before any valid chunk was observed');
      }
      return;
    }
    if (!facts.cleanFinish) {
      const reason = facts.timedOut
        ? 'timed out'
        : facts.truncated
          ? 'hit the probe buffer bound'
          : 'ended without a terminal chunk or [DONE]';
      const seenFinishes =
        finishes.size > 0
          ? `; finish reason(s) seen before termination: ${[...finishes].map((finish) => sanitizeNoteField(finish, 64)).join(', ')}`
          : '';
      result.chunkShape = unverified(
        `partial stream (${reason}); observed chunk shape(s) ${cleanDetail(shapes.slice(0, 3))}; full chunk behavior UNVERIFIED`,
      );
      result.finish = unverified(
        `partial stream (${reason})${seenFinishes}; complete finish behavior UNVERIFIED`,
      );
      result.usage = unverified(`partial stream (${reason}); usage/timings behavior UNVERIFIED`);
      result.reasoning = unverified(
        `partial stream (${reason}); reasoning_content behavior UNVERIFIED`,
      );
      return;
    }
    result.chunkShape = verified(`sanitized chunk shape(s) ${cleanDetail(shapes.slice(0, 3))}`);
    result.finish =
      finishes.size > 0
        ? verified(
            `observed finish reason(s): ${[...finishes].map((finish) => sanitizeNoteField(finish, 64)).join(', ')}${facts.finishesTruncated ? ' …[truncated]' : ''}`,
          )
        : unverified(
            'chunks were observed but no finish_reason string appeared; finish behavior UNVERIFIED',
          );
    result.usage = verified(
      `usage field ${facts.sawUsage ? 'observed' : 'not observed'}; timings field ${facts.sawTimings ? 'observed' : 'not observed'}; ` +
        `final metadata chunk usage ${facts.sawFinalUsage ? 'observed' : 'not observed'}, timings ${facts.sawFinalTimings ? 'observed' : 'not observed'}`,
    );
    result.reasoning = facts.sawReasoning
      ? verified(
          'reasoning_content observed in a delta; exact model/--reasoning-format dependence remains UNVERIFIED',
        )
      : unverified(
          'reasoning_content was not observed; model and --reasoning-format dependence are UNVERIFIED',
        );
  };

  try {
    const response = await fetch(`${settings.baseUrl.replace(/\/+$/, '')}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with a short greeting.' }],
        stream: true,
        max_tokens: 8,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      // An HTTP error is not clean stream evidence: the principal streaming
      // rows stay UNVERIFIED. The negative observation is recorded separately
      // in httpError (verified-negative when the error body was read).
      const payload = await readBoundedPayload(response);
      const noStream = `stream endpoint returned HTTP ${response.status}; no streaming behavior observed`;
      result.chunkShape = unverified(`${noStream}; chunk shape UNVERIFIED`);
      result.finish = unverified(`${noStream}; finish behavior UNVERIFIED`);
      result.usage = unverified(`${noStream}; usage/timings behavior UNVERIFIED`);
      result.reasoning = unverified(`${noStream}; reasoning_content behavior UNVERIFIED`);
      result.httpError = payload.ok
        ? verified(
            `HTTP ${response.status}; sanitized error shape ${cleanDetail(safeShape(payload.value))}; upstream body omitted`,
          )
        : unverified(
            `HTTP ${response.status} observed but the error body could not be read within bounds; upstream body omitted`,
          );
      return result;
    }
    if (response.body === null) return result;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines: string[] = [];
    let dataSize = 0;
    let done = false;
    let stopped = false;
    // Wire bytes of complete lines parsed in the current batch (reset per
    // read). Every complete line counts before it is handled or discarded;
    // only bytes after an already honored terminal event are exempt.
    let parsedBytes = 0;

    const consume = (data: string) => {
      if (data === '[DONE]') {
        done = true;
        facts.sawDone = true;
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(data);
      } catch {
        return;
      }
      facts.sawChunk = true;
      if (shapes.length < MAX_PROBE_RETAINED_SHAPES) {
        shapes.push(safeShape(payload));
      }
      let terminalInChunk = false;
      if (typeof payload === 'object' && payload !== null) {
        const record = payload as Record<string, unknown>;
        if ('usage' in record) facts.sawUsage = true;
        if ('timings' in record) facts.sawTimings = true;
        const choices = Array.isArray(record.choices) ? record.choices : [];
        const finalMetadata = choices.length === 0;
        if (finalMetadata && 'usage' in record) facts.sawFinalUsage = true;
        if (finalMetadata && 'timings' in record) facts.sawFinalTimings = true;
        for (const choice of choices) {
          if (typeof choice !== 'object' || choice === null) continue;
          const choiceRecord = choice as Record<string, unknown>;
          if (typeof choiceRecord.finish_reason === 'string') {
            if (
              finishes.size < MAX_PROBE_FINISH_REASONS ||
              finishes.has(choiceRecord.finish_reason)
            ) {
              finishes.add(choiceRecord.finish_reason);
            } else {
              facts.finishesTruncated = true;
            }
            terminalInChunk = true;
          }
          const delta = choiceRecord.delta;
          if (typeof delta === 'object' && delta !== null && 'reasoning_content' in delta) {
            facts.sawReasoning = true;
          }
        }
      }
      // Match provider behavior: the terminal chunk's own evidence is
      // recorded, then consumption stops immediately — a held-open response
      // cannot turn an observed finish into a timeout, and later lines (even
      // ones sharing this network buffer) are never consumed.
      if (terminalInChunk) {
        done = true;
      }
    };
    const consumeLine = (line: string, terminatorBytes: number) => {
      // `line` is the complete line content WITHOUT its terminator;
      // terminatorBytes is that terminator's actual wire length: 2 for CRLF,
      // 1 for LF, 0 for an unterminated EOF line. Account every complete line
      // BEFORE handling or discarding it — comments, event:/id:/retry:/
      // unknown fields, and blank separators included — so an oversized
      // non-data line cannot bypass the cap, and a later valid terminal cannot
      // retroactively clean an earlier oversized line. Only bytes after an
      // already honored terminal event are exempt: parsing stops there and
      // later lines are never accounted. All accounting is in UTF-8 wire bytes
      // and includes the exact terminator length, so CRLF lines count 2
      // terminator bytes and an EOF line counts 0 (no phantom byte).
      parsedBytes += wireBytes(line) + terminatorBytes;
      if (parsedBytes > MAX_PROBE_EVENT_BYTES) {
        facts.truncated = true;
        stopped = true;
        return;
      }
      const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (normalized === '') {
        if (dataLines.length > 0) consume(dataLines.join('\n'));
        dataLines = [];
        dataSize = 0;
      } else if (normalized.startsWith('data:')) {
        let value = normalized.slice(5);
        if (value.startsWith(' ')) value = value.slice(1);
        dataLines.push(value);
        dataSize += wireBytes(value) + terminatorBytes;
        if (dataSize > MAX_PROBE_EVENT_BYTES) {
          facts.truncated = true;
          stopped = true;
        }
      }
    };

    let eof = false;
    try {
      while (!done && !stopped) {
        const chunk = await reader.read();
        if (chunk.done) {
          eof = true;
          buffer += decoder.decode();
          parsedBytes = 0;
          // Unterminated EOF line: zero terminator bytes are added.
          if (buffer.length > 0) consumeLine(buffer, 0);
          if (dataLines.length > 0) consume(dataLines.join('\n'));
          break;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
        parsedBytes = 0;
        let newlineIndex: number;
        while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
          const raw = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          // A trailing \r belongs to the terminator, not the line content:
          // CRLF counts 2 terminator bytes, LF counts 1.
          const crlf = raw.endsWith('\r');
          consumeLine(crlf ? raw.slice(0, -1) : raw, crlf ? 2 : 1);
          // Stop immediately at the terminal chunk or bound, even when later
          // lines share the same network buffer.
          if (stopped || done) break;
        }
        // Bounds apply only to unparsed leftover data, after complete events
        // (especially the terminal chunk) have been handled: a single
        // coalesced read whose valid terminal event is followed by oversized
        // late lines is honored, and every later byte in that read is ignored.
        // Every complete line counts toward the per-batch bound in consumeLine
        // before it is handled or discarded, so oversized comments and other
        // non-data fields cannot bypass the cap; oversized individual data
        // events still fail via the per-event bound, and an unbounded leftover
        // (no newline) still fails here. All accounting is in UTF-8 wire bytes
        // with the exact terminator length (CRLF 2, LF 1, unterminated EOF 0).
        if (!stopped && !done && wireBytes(buffer) > MAX_PROBE_EVENT_BYTES) {
          facts.truncated = true;
          stopped = true;
        }
      }
    } catch {
      if (timedOut) facts.timedOut = true;
    }
    if ((stopped || done) && !eof) {
      // Stopped before EOF (terminal chunk or bound): cancel the reader so a
      // held-open upstream socket is closed instead of awaited to timeout.
      try {
        await reader.cancel();
      } catch {
        // Best-effort: the peer may already have closed.
      }
    }
    reader.releaseLock();
    derive();
  } catch {
    if (timedOut) facts.timedOut = true;
    derive();
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return result;
}

async function probeError(
  settings: ProviderSettings,
  model: string,
  content: string,
): Promise<Observation> {
  const result = await request(settings, '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content }],
      stream: false,
      max_tokens: 1,
    }),
  });
  if (result.response === undefined) return unverified(`request ${result.failure ?? 'failed'}`);
  const payload = await readBodyWithinDeadline(result, result.response);
  if (!payload.ok) {
    return unverified(
      `HTTP ${result.response.status} observed but ${bodyReadFailure(result)}; error shape UNVERIFIED; upstream body omitted`,
    );
  }
  return verified(
    `HTTP ${result.response.status}; sanitized response shape ${cleanDetail(safeShape(payload.value))}; upstream body omitted`,
  );
}

function noModelStreamResult(reason: string): StreamProbeResult {
  return {
    chunkShape: unverified(reason),
    finish: unverified(reason),
    usage: unverified(reason),
    reasoning: unverified(reason),
    httpError: null,
    facts: emptyFacts(),
  };
}

/**
 * Aggregates per-model stream probes into the principal register rows without
 * collapsing to the first model: every model's evidence is preserved, and a
 * row is verified only when every model's stream completed cleanly (and, for
 * finish reasons, every model reported affirmative evidence). Models that
 * were discovered but not probed (cap/aggregate deadline) force every row
 * UNVERIFIED with an explicit note — never silently omitted or upgraded.
 */
function aggregateStreamProbes(
  streamProbes: Array<{ model: ModelSummary; probe: StreamProbeResult }>,
  unprobedModels: ModelSummary[] = [],
): Pick<StreamProbeResult, 'chunkShape' | 'finish' | 'usage' | 'reasoning'> {
  if (streamProbes.length === 0) {
    const empty = noModelStreamResult(
      unprobedModels.length > 0
        ? `no model could be probed within the aggregate probe bound (${unprobedModels.length} discovered model(s) unprobed)`
        : 'no discovered model available',
    );
    return {
      chunkShape: empty.chunkShape,
      finish: empty.finish,
      usage: empty.usage,
      reasoning: empty.reasoning,
    };
  }
  if (streamProbes.length === 1 && unprobedModels.length === 0) {
    const only = streamProbes[0]!.probe;
    return {
      chunkShape: only.chunkShape,
      finish: only.finish,
      usage: only.usage,
      reasoning: only.reasoning,
    };
  }
  const reported = streamProbes.slice(0, MAX_PROBE_MODELS_REPORTED);
  const truncation =
    streamProbes.length > MAX_PROBE_MODELS_REPORTED
      ? `; ${streamProbes.length - MAX_PROBE_MODELS_REPORTED} further model(s) not listed`
      : '';
  const label = (entry: { model: ModelSummary }) => sanitizeNoteField(entry.model.id, 64);
  const allClean = streamProbes.every(
    (entry) => entry.probe.facts.sawChunk && entry.probe.facts.cleanFinish,
  );
  const cleanCount = streamProbes.filter(
    (entry) => entry.probe.facts.sawChunk && entry.probe.facts.cleanFinish,
  ).length;

  const chunkShape = allClean
    ? verified(
        `per-model sanitized chunk shape(s): ${reported
          .map((entry) => `${label(entry)}: ${entry.probe.facts.firstShapeDetail}`)
          .join('; ')}${truncation}`,
      )
    : unverified(
        `only ${cleanCount} of ${streamProbes.length} model streams completed cleanly; per-model chunk shapes partially observed (${reported
          .map(
            (entry) =>
              `${label(entry)}: ${entry.probe.facts.firstShapeDetail || 'no chunk observed'}`,
          )
          .join('; ')}${truncation}); UNVERIFIED`,
      );

  // Aggregate finish is verified only with affirmative evidence from every
  // included model: clean [DONE] streams without any finish_reason must not
  // be upgraded to verified finish behavior.
  const allHaveFinishes = streamProbes.every((entry) => entry.probe.facts.finishes.length > 0);
  const finish =
    allClean && allHaveFinishes
      ? verified(
          `per-model finish reason(s): ${reported
            .map((entry) => {
              const finishes = entry.probe.facts.finishes
                .map((finish) => sanitizeNoteField(finish, 32))
                .join('/');
              return `${label(entry)}: ${finishes}`;
            })
            .join('; ')}${truncation}`,
        )
      : unverified(
          allClean
            ? `clean streams completed but ${streamProbes.length - streamProbes.filter((entry) => entry.probe.facts.finishes.length > 0).length} of ${streamProbes.length} model(s) reported no finish_reason; aggregate finish behavior UNVERIFIED`
            : `only ${cleanCount} of ${streamProbes.length} model streams completed cleanly; per-model finish behavior UNVERIFIED`,
        );

  const usage = allClean
    ? verified(
        `per-model usage/timings: ${reported
          .map(
            (entry) =>
              `${label(entry)}: usage ${entry.probe.facts.sawUsage ? 'observed' : 'not observed'}, timings ${entry.probe.facts.sawTimings ? 'observed' : 'not observed'}, final metadata usage ${entry.probe.facts.sawFinalUsage ? 'observed' : 'not observed'}, timings ${entry.probe.facts.sawFinalTimings ? 'observed' : 'not observed'}`,
          )
          .join('; ')}${truncation}`,
      )
    : unverified(
        `only ${cleanCount} of ${streamProbes.length} model streams completed cleanly; per-model usage/timings behavior UNVERIFIED`,
      );

  const reasoningObserved = streamProbes.filter((entry) => entry.probe.facts.sawReasoning).length;
  const reasoning =
    allClean && reasoningObserved === streamProbes.length
      ? verified(
          `reasoning_content observed in deltas for all ${streamProbes.length} models; exact model/--reasoning-format dependence remains UNVERIFIED`,
        )
      : unverified(
          allClean
            ? `reasoning_content observed for ${reasoningObserved} of ${streamProbes.length} models (${reported
                .map(
                  (entry) =>
                    `${label(entry)}: ${entry.probe.facts.sawReasoning ? 'observed' : 'not observed'}`,
                )
                .join('; ')}${truncation}); model and --reasoning-format dependence UNVERIFIED`
            : `only ${cleanCount} of ${streamProbes.length} model streams completed cleanly; reasoning_content behavior UNVERIFIED`,
        );

  const rows = { chunkShape, finish, usage, reasoning };
  if (unprobedModels.length === 0) {
    return rows;
  }
  // Explicit overflow reporting: unprobed models downgrade every aggregate
  // row to UNVERIFIED with their ids named — never silently omitted.
  const note = `; ${unprobedModels.length} discovered model(s) not probed (model cap or aggregate deadline): ${unprobedModels
    .slice(0, MAX_PROBE_MODELS_REPORTED)
    .map((model) => sanitizeNoteField(model.id, 64))
    .join(
      ', ',
    )}${unprobedModels.length > MAX_PROBE_MODELS_REPORTED ? ', …' : ''} — unobserved behavior UNVERIFIED`;
  const downgrade = (observation: Observation): Observation =>
    unverified(`${observation.detail}${note}`);
  return {
    chunkShape: downgrade(rows.chunkShape),
    finish: downgrade(rows.finish),
    usage: downgrade(rows.usage),
    reasoning: downgrade(rows.reasoning),
  };
}

export async function liveObservations(settings: ProviderSettings): Promise<Observations> {
  const withoutAuth = await probeModels(settings, false);
  const withAuth =
    settings.apiKey === undefined
      ? { observation: unverified('LLAMA_API_KEY is not configured'), models: null }
      : await probeModels(settings, true);
  const models = withAuth.models ?? withoutAuth.models;
  const props = await probeProps(settings);
  const tokenize = await probeTokenize(settings, '/tokenize');
  const tokenizeV1 = await probeTokenize(settings, '/v1/tokenize');

  // Exercise discovered models, not just the first, so multi-model and router
  // observations reflect actual per-model probes. Work is bounded twice: at
  // most MAX_PROBE_MODELS_PROBED models are probed (bounding retained
  // results), and the whole phase shares one aggregate deadline budget so N
  // stalling models cannot take N×timeout. Unprobed models are reported
  // explicitly as UNVERIFIED, never silently omitted.
  const modelList = models ?? [];
  const streamProbes: Array<{ model: ModelSummary; probe: StreamProbeResult }> = [];
  const unprobedModels: ModelSummary[] = [];
  const phaseBudgetMs = Math.max(settings.timeoutMs * 2, 500);
  const phaseDeadline = Date.now() + phaseBudgetMs;
  for (let index = 0; index < modelList.length; index += 1) {
    const model = modelList[index]!;
    if (streamProbes.length >= MAX_PROBE_MODELS_PROBED) {
      unprobedModels.push(...modelList.slice(index));
      break;
    }
    const remainingMs = phaseDeadline - Date.now();
    if (remainingMs <= 0) {
      unprobedModels.push(...modelList.slice(index));
      break;
    }
    streamProbes.push({
      model,
      probe: await probeStream(
        { ...settings, timeoutMs: Math.min(settings.timeoutMs, remainingMs) },
        model.id,
      ),
    });
  }
  const stream = aggregateStreamProbes(streamProbes, unprobedModels);

  // Explicit verified-negative row: HTTP error responses are recorded here,
  // never as clean stream evidence in the principal rows. Verified only when
  // every probed model has conclusive evidence (a read error body or a clean
  // 200 stream); unprobed models downgrade the row like the principal rows.
  const streamErrorRow = (() => {
    if (streamProbes.length === 0) {
      return unverified(
        unprobedModels.length > 0
          ? `no model could be probed within the aggregate probe bound (${unprobedModels.length} discovered model(s) unprobed)`
          : 'no discovered model available',
      );
    }
    const reported = streamProbes.slice(0, MAX_PROBE_MODELS_REPORTED);
    const detail = reported
      .map((entry) => {
        const label = sanitizeNoteField(entry.model.id, 64);
        if (entry.probe.httpError !== null) {
          return `${label}: ${entry.probe.httpError.detail}`;
        }
        return `${label}: no HTTP error (HTTP 200 stream received)`;
      })
      .join('; ');
    const conclusive = streamProbes.every(
      (entry) =>
        entry.probe.httpError?.status === 'verified' ||
        (entry.probe.httpError === null &&
          entry.probe.facts.sawChunk &&
          entry.probe.facts.cleanFinish),
    );
    const observation = conclusive
      ? verified(`per-model streaming endpoint responses: ${detail}`)
      : unverified(`per-model streaming endpoint responses inconclusive: ${detail}`);
    if (unprobedModels.length === 0) {
      return observation;
    }
    return unverified(
      `${observation.detail}; ${unprobedModels.length} discovered model(s) not probed (model cap or aggregate deadline) — unobserved behavior UNVERIFIED`,
    );
  })();

  const unknown = await probeError(settings, UNKNOWN_MODEL, 'probe');
  const oversized =
    modelList.length === 0
      ? unverified('no discovered model available for an oversized-prompt request')
      : await probeError(settings, modelList[0]!.id, 'x'.repeat(32_000));

  const multiModelBehavior = (() => {
    if (models === null || models.length === 0) {
      return unverified('multiple models/router mode not established by this probe');
    }
    if (models.length === 1) {
      return unverified('only one model discovered; router mode not established by this probe');
    }
    // A model counts as exercised only when its stream completed cleanly;
    // partial streams (timeout/truncation/no terminal) do not count, and
    // unprobed models make router behavior explicitly UNVERIFIED.
    if (unprobedModels.length > 0) {
      return unverified(
        `${unprobedModels.length} of ${models.length} discovered models were not probed (model cap or aggregate deadline): ${unprobedModels
          .slice(0, MAX_PROBE_MODELS_REPORTED)
          .map((model) => sanitizeNoteField(model.id, 64))
          .join(', ')} — per-model router behavior UNVERIFIED`,
      );
    }
    const exercised = streamProbes.filter(
      (entry) => entry.probe.facts.sawChunk && entry.probe.facts.cleanFinish,
    );
    if (exercised.length !== streamProbes.length) {
      return unverified(
        `only ${exercised.length} of ${models.length} discovered models completed a clean observable stream; per-model router behavior partially UNVERIFIED`,
      );
    }
    const perModel = streamProbes
      .slice(0, MAX_PROBE_MODELS_REPORTED)
      .map((entry) => {
        const finishes =
          entry.probe.facts.finishes.length > 0
            ? entry.probe.facts.finishes.map((finish) => sanitizeNoteField(finish, 32)).join('/')
            : 'none observed';
        const context =
          entry.model.contextLength === null
            ? 'context length not exposed'
            : `context length ${entry.model.contextLength}`;
        return `${sanitizeNoteField(entry.model.id, 64)} (finish: ${finishes}; reasoning: ${entry.probe.facts.sawReasoning ? 'observed' : 'not observed'}; ${context})`;
      })
      .join('; ');
    return verified(`exercised all ${models.length} discovered models; per-model: ${perModel}`);
  })();

  return {
    'GET /v1/models response shape and model id format': withoutAuth.observation,
    'Streaming chunk shape and finish reasons': stream.chunkShape,
    'Final usage/timings chunk': stream.usage,
    'reasoning_content behavior': stream.reasoning,
    'Context length discovery (/props and router mode)': props,
    // Derived from the actual sub-probes: a combined note is verified only
    // when both endpoint probes were actually observed.
    'Tokenize endpoint availability':
      tokenize.status === 'verified' && tokenizeV1.status === 'verified'
        ? verified(`/tokenize: ${tokenize.detail}; /v1/tokenize: ${tokenizeV1.detail}`)
        : unverified(`/tokenize: ${tokenize.detail}; /v1/tokenize: ${tokenizeV1.detail}`),
    'Authentication with LLAMA_API_KEY': withAuth.observation,
    'Authentication without LLAMA_API_KEY': withoutAuth.observation,
    'Unknown-model error response': unknown,
    'Oversized-prompt error response': oversized,
    'Multi-model discovery':
      models === null
        ? unverified('no usable model list discovered')
        : verified(
            `${models.length} model id(s) discovered: ${models
              .slice(0, 10)
              .map((model) => sanitizeNoteField(model.id, 64))
              .join(', ')}${models.length > 10 ? ', …' : ''}`,
          ),
    'Multi-model/router behavior': multiModelBehavior,
    'Streaming finish reasons': stream.finish,
    'Streaming endpoint error responses': streamErrorRow,
  };
}

export function renderNotes(observations: Observations, live: boolean): string {
  // Observation details are already sanitized by sanitizeNoteField/cleanDetail
  // (control characters removed, length bounded, HTML entities and
  // Markdown/table metacharacters escaped) and capped by boundDetail, so they
  // are interpolated verbatim; re-escaping would double-escape.
  const rows = Object.entries(observations)
    .map(([item, observation]) => `| ${item} | **${observation.status}** | ${observation.detail} |`)
    .join('\n');
  return `# llama.cpp provider notes\n\n> Live probe: ${live ? 'run against the configured LLAMA_BASE_URL; raw payloads and credentials are intentionally omitted.' : '**NOT RUN — LLAMA_BASE_URL is not set.** Every live item is UNVERIFIED; no behavior is guessed.'}\n> The deterministic HTTP fixture used by tests is a test double, not live-provider evidence.\n\n## Live observation register\n\n| Item | Status | Observation |\n| --- | --- | --- |\n${rows}\n\n## Deterministic mock fixture (verified test double only)\n\n- **verified:** \`GET /v1/models\` returns \`data[]\` with string ids and a numeric \`context_length\` fixture value.\n- **verified:** streaming fixtures use OpenAI-compatible \`choices[0].delta.content\`, separate \`delta.reasoning_content\`, \`finish_reason\`, final usage/timings metadata, and \`data: [DONE]\`.\n- **verified:** the fixture can return deterministic malformed chunks, HTTP failures, stalled streams, and cancellation gates for tests.\n- **UNVERIFIED:** these fixture choices do not establish what any live llama.cpp version or router does.\n\n## Limitations\n\n- Context budgeting and tokenization remain UNVERIFIED until a live probe establishes the endpoint and response shape; Phase 3 must not assume a tokenize endpoint or per-model context length.\n- Reasoning output depends on the model and llama.cpp \`--reasoning-format\` configuration; absence in one probe is not proof of universal absence.\n- The oversized-prompt probe is bounded and may not exceed a large live context; a successful response is not evidence that oversized prompts are accepted generally.\n- All upstream reads are byte-bounded and every upstream-derived note field is sanitized (control characters removed, length bounded, HTML and Markdown/table metacharacters escaped); a body that exceeds the bound is recorded as UNVERIFIED rather than read without limit.\n- Request deadlines stay active through body consumption; a stalled body yields UNVERIFIED notes rather than a hung probe. Stream behavior notes are verified only for cleanly completed streams; partial streams (timeout, buffer bound, or EOF without a terminal chunk) are UNVERIFIED with observed evidence preserved. Distinct finish reasons, listed models, and total detail length are capped with truncation reporting.\n- No credentials, raw upstream bodies, message contents, stack traces, or filesystem paths are written to this file.\n`;
}

async function main(): Promise<void> {
  loadDotEnvFile();
  const settings = resolveProviderSettings(loadConfig());
  const live = settings !== null;
  const observations = live
    ? await liveObservations(settings)
    : emptyObservations('LLAMA_BASE_URL is not configured; no live request was made');
  const notes = await format(renderNotes(observations, live), {
    parser: 'markdown',
    printWidth: 100,
    endOfLine: 'lf',
  });
  await writeFile(notesPath, notes, 'utf8');
  if (!live) {
    console.log(
      'probe:provider: SKIPPED — LLAMA_BASE_URL is not set; notes mark all live items UNVERIFIED',
    );
    return;
  }
  console.log(
    `probe:provider: wrote ${notesPath} with sanitized observations; credentials and raw payloads omitted`,
  );
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((error: unknown) => {
    // Do not print arbitrary fetch/upstream errors: they can contain URLs or
    // credentials. Configuration validation messages contain field paths only.
    const message =
      error instanceof ConfigError ? error.message : 'unexpected probe failure (details withheld)';
    console.error(`probe:provider: FAIL — ${message}`);
    process.exitCode = 1;
  });
}
