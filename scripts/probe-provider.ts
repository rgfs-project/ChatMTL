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
  sawUsage: boolean;
  sawTimings: boolean;
  sawFinalUsage: boolean;
  sawFinalTimings: boolean;
  sawReasoning: boolean;
  timedOut: boolean;
  truncated: boolean;
}

export interface StreamProbeResult {
  chunkShape: Observation;
  finish: Observation;
  usage: Observation;
  reasoning: Observation;
  facts: StreamFacts;
}

const notesPath = fileURLToPath(new URL('../docs/provider-notes.md', import.meta.url));
const UNKNOWN_MODEL = '__chatds_probe_unknown_model__';
/** Hard bound for any single upstream JSON read (models, props, errors). */
const MAX_PROBE_JSON_BYTES = 262_144;
/** Hard bound for one buffered SSE event/line buffer while probing streams. */
const MAX_PROBE_EVENT_BYTES = 1_000_000;
/** How many sanitized chunk shapes are retained for the notes. */
const MAX_PROBE_RETAINED_SHAPES = 5;

function unverified(detail: string): Observation {
  return { status: 'UNVERIFIED', detail };
}

function verified(detail: string): Observation {
  return { status: 'verified', detail };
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
  ];
  return Object.fromEntries(items.map((item) => [item, unverified(reason)]));
}

/**
 * Sanitizes any upstream-derived string before it reaches the Markdown notes:
 * control characters (including newlines) become spaces, length is bounded,
 * and Markdown/table metacharacters are escaped so a malicious upstream value
 * (for example a finish_reason) cannot inject rows, links, or formatting.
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

async function request(
  settings: ProviderSettings,
  path: string,
  init: RequestInit = {},
  includeAuth = true,
): Promise<{ response?: Response; failure?: string }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, settings.timeoutMs);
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
    return { response };
  } catch {
    return { failure: timedOut ? 'timeout' : 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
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
  const payload = await readBoundedPayload(result.response);
  const models = payload.ok ? modelSummaries(payload.value) : null;
  const shape = payload.ok ? safeShape(payload.value) : undefined;
  if (!result.response.ok) {
    return {
      observation: verified(
        `HTTP ${result.response.status}; sanitized response shape ${payload.ok ? cleanDetail(shape) : 'not read within bounds'}; usable model list not established`,
      ),
      models: null,
    };
  }
  if (!payload.ok) {
    return {
      observation: unverified(
        `HTTP ${result.response.status} but the body exceeded the probe read bound or was not valid JSON; model list UNVERIFIED`,
      ),
      models: null,
    };
  }
  if (models === null) {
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
  const payload = await readBoundedPayload(result.response);
  const nCtx =
    payload.ok &&
    typeof payload.value === 'object' &&
    payload.value !== null &&
    'n_ctx' in payload.value
      ? (payload.value as { n_ctx?: unknown }).n_ctx
      : undefined;
  return verified(
    `HTTP ${result.response.status}; n_ctx ${typeof nCtx === 'number' ? `number (${nCtx})` : 'not discovered'}; sanitized shape ${payload.ok ? cleanDetail(safeShape(payload.value)) : 'not read within bounds'}`,
  );
}

async function probeTokenize(settings: ProviderSettings, path: string): Promise<Observation> {
  const result = await request(settings, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'probe' }),
  });
  if (result.response === undefined) return unverified(`request ${result.failure ?? 'failed'}`);
  const payload = await readBoundedPayload(result.response);
  return verified(
    `HTTP ${result.response.status}; content-type ${sanitizeNoteField(result.response.headers.get('content-type') ?? 'unknown', 80)}; sanitized shape ${payload.ok ? cleanDetail(safeShape(payload.value)) : 'not read within bounds'}`,
  );
}

function emptyFacts(): StreamFacts {
  return {
    sawChunk: false,
    finishes: [],
    sawUsage: false,
    sawTimings: false,
    sawFinalUsage: false,
    sawFinalTimings: false,
    sawReasoning: false,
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
    facts,
  };
  const shapes: unknown[] = [];
  const finishes = new Set<string>();

  const derive = () => {
    facts.finishes = [...finishes];
    if (!facts.sawChunk) {
      if (facts.timedOut) {
        result.chunkShape = unverified('stream timed out before any valid chunk was observed');
      }
      return;
    }
    result.chunkShape = verified(`sanitized chunk shape(s) ${cleanDetail(shapes.slice(0, 3))}`);
    result.finish =
      finishes.size > 0
        ? verified(
            `observed finish reason(s): ${[...finishes].map((finish) => sanitizeNoteField(finish, 64)).join(', ')}`,
          )
        : unverified(
            'chunks were observed but no finish_reason string appeared; finish behavior UNVERIFIED',
          );
    result.usage = verified(
      `usage field ${facts.sawUsage ? 'observed' : 'not observed'}; timings field ${facts.sawTimings ? 'observed' : 'not observed'}; ` +
        `final metadata chunk usage ${facts.sawFinalUsage ? 'observed' : 'not observed'}, timings ${facts.sawFinalTimings ? 'observed' : 'not observed'}` +
        (facts.truncated ? '; stream stopped early at the probe buffer bound' : '') +
        (facts.timedOut ? '; stream timed out before finishing' : ''),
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
      const payload = await readBoundedPayload(response);
      result.chunkShape = verified(
        `HTTP ${response.status}; sanitized error shape ${payload.ok ? cleanDetail(safeShape(payload.value)) : 'not read within bounds'}; upstream body omitted`,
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

    const consume = (data: string) => {
      if (data === '[DONE]') {
        done = true;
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
            finishes.add(choiceRecord.finish_reason);
          }
          const delta = choiceRecord.delta;
          if (typeof delta === 'object' && delta !== null && 'reasoning_content' in delta) {
            facts.sawReasoning = true;
          }
        }
      }
    };
    const consumeLine = (line: string) => {
      const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (normalized === '') {
        if (dataLines.length > 0) consume(dataLines.join('\n'));
        dataLines = [];
        dataSize = 0;
      } else if (normalized.startsWith('data:')) {
        let value = normalized.slice(5);
        if (value.startsWith(' ')) value = value.slice(1);
        dataLines.push(value);
        dataSize += value.length + 1;
        if (dataSize > MAX_PROBE_EVENT_BYTES) {
          facts.truncated = true;
          stopped = true;
        }
      }
    };

    try {
      while (!done && !stopped) {
        const chunk = await reader.read();
        if (chunk.done) {
          buffer += decoder.decode();
          if (buffer.length > 0) consumeLine(buffer);
          if (dataLines.length > 0) consume(dataLines.join('\n'));
          break;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
        if (buffer.length > MAX_PROBE_EVENT_BYTES) {
          facts.truncated = true;
          stopped = true;
          break;
        }
        let newlineIndex: number;
        while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          consumeLine(line);
          if (stopped) break;
        }
      }
    } catch {
      if (timedOut) facts.timedOut = true;
    }
    if (stopped) {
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
  const payload = await readBoundedPayload(result.response);
  return verified(
    `HTTP ${result.response.status}; sanitized response shape ${payload.ok ? cleanDetail(safeShape(payload.value)) : 'not read within bounds'}; upstream body omitted`,
  );
}

function noModelStreamResult(reason: string): StreamProbeResult {
  return {
    chunkShape: unverified(reason),
    finish: unverified(reason),
    usage: unverified(reason),
    reasoning: unverified(reason),
    facts: emptyFacts(),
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

  // Exercise every discovered model, not just the first, so multi-model and
  // router observations reflect actual per-model probes.
  const modelList = models ?? [];
  const streamProbes: Array<{ model: ModelSummary; probe: StreamProbeResult }> = [];
  for (const model of modelList) {
    streamProbes.push({ model, probe: await probeStream(settings, model.id) });
  }
  const stream =
    streamProbes.length === 0
      ? noModelStreamResult('no discovered model available')
      : streamProbes[0]!.probe;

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
    const exercised = streamProbes.filter((entry) => entry.probe.facts.sawChunk);
    if (exercised.length !== streamProbes.length) {
      return unverified(
        `only ${exercised.length} of ${models.length} discovered models produced observable chunks; per-model router behavior partially UNVERIFIED`,
      );
    }
    const perModel = streamProbes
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
  };
}

export function renderNotes(observations: Observations, live: boolean): string {
  // Observation details are already sanitized by sanitizeNoteField/cleanDetail
  // (pipes and Markdown metacharacters escaped, control characters removed),
  // so they are interpolated verbatim; re-escaping would double-escape.
  const rows = Object.entries(observations)
    .map(([item, observation]) => `| ${item} | **${observation.status}** | ${observation.detail} |`)
    .join('\n');
  return `# llama.cpp provider notes\n\n> Live probe: ${live ? 'run against the configured LLAMA_BASE_URL; raw payloads and credentials are intentionally omitted.' : '**NOT RUN — LLAMA_BASE_URL is not set.** Every live item is UNVERIFIED; no behavior is guessed.'}\n> The deterministic HTTP fixture used by tests is a test double, not live-provider evidence.\n\n## Live observation register\n\n| Item | Status | Observation |\n| --- | --- | --- |\n${rows}\n\n## Deterministic mock fixture (verified test double only)\n\n- **verified:** \`GET /v1/models\` returns \`data[]\` with string ids and a numeric \`context_length\` fixture value.\n- **verified:** streaming fixtures use OpenAI-compatible \`choices[0].delta.content\`, separate \`delta.reasoning_content\`, \`finish_reason\`, final usage/timings metadata, and \`data: [DONE]\`.\n- **verified:** the fixture can return deterministic malformed chunks, HTTP failures, stalled streams, and cancellation gates for tests.\n- **UNVERIFIED:** these fixture choices do not establish what any live llama.cpp version or router does.\n\n## Limitations\n\n- Context budgeting and tokenization remain UNVERIFIED until a live probe establishes the endpoint and response shape; Phase 3 must not assume a tokenize endpoint or per-model context length.\n- Reasoning output depends on the model and llama.cpp \`--reasoning-format\` configuration; absence in one probe is not proof of universal absence.\n- The oversized-prompt probe is bounded and may not exceed a large live context; a successful response is not evidence that oversized prompts are accepted generally.\n- All upstream reads are byte-bounded and every upstream-derived note field is sanitized (control characters removed, length bounded, Markdown/table metacharacters escaped); a body that exceeds the bound is recorded as UNVERIFIED rather than read without limit.\n- No credentials, raw upstream bodies, message contents, stack traces, or filesystem paths are written to this file.\n`;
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
