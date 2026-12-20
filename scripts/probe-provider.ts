import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { format } from 'prettier';

import {
  ConfigError,
  loadConfig,
  loadDotEnvFile,
  resolveProviderSettings,
  type ProviderSettings,
} from '../server/src/config';

type Status = 'verified' | 'UNVERIFIED';
interface Observation {
  status: Status;
  detail: string;
}
type Observations = Record<string, Observation>;

const notesPath = fileURLToPath(new URL('../docs/provider-notes.md', import.meta.url));
const UNKNOWN_MODEL = '__chatds_probe_unknown_model__';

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
  return (JSON.stringify(value) ?? String(value)).replaceAll('|', '\\|').replaceAll('\n', ' ');
}

async function responsePayload(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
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

function modelIds(payload: unknown): string[] | null {
  if (typeof payload !== 'object' || payload === null || !('data' in payload)) return null;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const ids: string[] = [];
  for (const item of data) {
    if (typeof item !== 'object' || item === null || !('id' in item)) return null;
    const id = (item as { id?: unknown }).id;
    if (typeof id !== 'string' || id.length === 0) return null;
    ids.push(id);
  }
  return ids;
}

async function probeModels(settings: ProviderSettings, includeAuth: boolean) {
  const result = await request(settings, '/v1/models', {}, includeAuth);
  if (result.response === undefined) {
    return { observation: unverified(`request ${result.failure ?? 'failed'}`), ids: null };
  }
  const payload = await responsePayload(result.response);
  const ids = modelIds(payload);
  const shape = safeShape(payload);
  if (!result.response.ok || ids === null) {
    return {
      observation: verified(
        `HTTP ${result.response.status}; sanitized response shape ${cleanDetail(shape)}; usable model list ${ids === null ? 'not established' : 'established'}`,
      ),
      ids: null,
    };
  }
  return {
    observation: verified(
      `HTTP ${result.response.status}; data[] with ${ids.length} non-empty string id(s), lengths ${ids.map((id) => id.length).join(',')}; sanitized shape ${cleanDetail(shape)}`,
    ),
    ids,
  };
}

async function probeProps(settings: ProviderSettings): Promise<Observation> {
  const result = await request(settings, '/props');
  if (result.response === undefined) return unverified(`request ${result.failure ?? 'failed'}`);
  const payload = await responsePayload(result.response);
  const nCtx =
    typeof payload === 'object' && payload !== null && 'n_ctx' in payload
      ? (payload as { n_ctx?: unknown }).n_ctx
      : undefined;
  return verified(
    `HTTP ${result.response.status}; n_ctx ${typeof nCtx === 'number' ? `number (${nCtx})` : 'not discovered'}; sanitized shape ${cleanDetail(safeShape(payload))}`,
  );
}

async function probeTokenize(settings: ProviderSettings, path: string): Promise<Observation> {
  const result = await request(settings, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'probe' }),
  });
  if (result.response === undefined) return unverified(`request ${result.failure ?? 'failed'}`);
  const payload = await responsePayload(result.response);
  return verified(
    `HTTP ${result.response.status}; content-type ${result.response.headers.get('content-type') ?? 'unknown'}; sanitized shape ${cleanDetail(safeShape(payload))}`,
  );
}

async function probeStream(settings: ProviderSettings, model: string) {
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
  const result = {
    chunkShape: unverified('no valid streaming chunk observed'),
    finish: unverified('no finish reason observed'),
    usage: unverified('no final usage/timings chunk observed'),
    reasoning: unverified('no reasoning_content field observed'),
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
      const payload = await responsePayload(response);
      result.chunkShape = verified(
        `HTTP ${response.status}; sanitized error shape ${cleanDetail(safeShape(payload))}`,
      );
      return result;
    }
    if (response.body === null) return result;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines: string[] = [];
    let sawChunk = false;
    let sawUsage = false;
    let sawTimings = false;
    let sawFinalUsage = false;
    let sawFinalTimings = false;
    let sawReasoning = false;
    const finishes = new Set<string>();
    const shapes: unknown[] = [];
    let done = false;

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
      sawChunk = true;
      shapes.push(safeShape(payload));
      if (typeof payload === 'object' && payload !== null) {
        const record = payload as Record<string, unknown>;
        if ('usage' in record) sawUsage = true;
        if ('timings' in record) sawTimings = true;
        const choices = Array.isArray(record.choices) ? record.choices : [];
        const finalMetadata = choices.length === 0;
        if (finalMetadata && 'usage' in record) sawFinalUsage = true;
        if (finalMetadata && 'timings' in record) sawFinalTimings = true;
        for (const choice of choices) {
          if (typeof choice !== 'object' || choice === null) continue;
          const choiceRecord = choice as Record<string, unknown>;
          if (typeof choiceRecord.finish_reason === 'string') {
            finishes.add(choiceRecord.finish_reason);
          }
          const delta = choiceRecord.delta;
          if (typeof delta === 'object' && delta !== null && 'reasoning_content' in delta) {
            sawReasoning = true;
          }
        }
      }
    };
    const consumeLine = (line: string) => {
      const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (normalized === '') {
        if (dataLines.length > 0) consume(dataLines.join('\n'));
        dataLines = [];
      } else if (normalized.startsWith('data:')) {
        let value = normalized.slice(5);
        if (value.startsWith(' ')) value = value.slice(1);
        dataLines.push(value);
      }
    };

    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) {
        buffer += decoder.decode();
        if (buffer.length > 0) consumeLine(buffer);
        if (dataLines.length > 0) consume(dataLines.join('\n'));
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        consumeLine(line);
      }
    }
    if (sawChunk) {
      result.chunkShape = verified(`sanitized chunk shape(s) ${cleanDetail(shapes.slice(0, 3))}`);
    }
    result.finish =
      finishes.size > 0
        ? verified(`observed finish reason(s): ${[...finishes].join(', ')}`)
        : verified(
            'no finish_reason string appeared in the observed stream; other servers UNVERIFIED',
          );
    result.usage = verified(
      `usage field ${sawUsage ? 'observed' : 'not observed'}; timings field ${sawTimings ? 'observed' : 'not observed'}; ` +
        `final metadata chunk usage ${sawFinalUsage ? 'observed' : 'not observed'}, timings ${sawFinalTimings ? 'observed' : 'not observed'}`,
    );
    result.reasoning = sawReasoning
      ? verified(
          'reasoning_content observed in a delta; exact model/--reasoning-format dependence remains UNVERIFIED',
        )
      : unverified(
          'reasoning_content was not observed; model and --reasoning-format dependence are UNVERIFIED',
        );
  } catch {
    if (timedOut) result.chunkShape = unverified('stream timed out');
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
  const payload = await responsePayload(result.response);
  return verified(
    `HTTP ${result.response.status}; sanitized response shape ${cleanDetail(safeShape(payload))}; upstream body omitted`,
  );
}

async function liveObservations(settings: ProviderSettings): Promise<Observations> {
  const withoutAuth = await probeModels(settings, false);
  const withAuth =
    settings.apiKey === undefined
      ? { observation: unverified('LLAMA_API_KEY is not configured'), ids: null }
      : await probeModels(settings, true);
  const models = withAuth.ids ?? withoutAuth.ids;
  const props = await probeProps(settings);
  const tokenize = await probeTokenize(settings, '/tokenize');
  const tokenizeV1 = await probeTokenize(settings, '/v1/tokenize');
  const stream =
    models === null || models.length === 0
      ? {
          chunkShape: unverified('no discovered model available'),
          finish: unverified('no discovered model available'),
          usage: unverified('no discovered model available'),
          reasoning: unverified('no discovered model available'),
        }
      : await probeStream(settings, models[0]!);
  const unknown = await probeError(settings, UNKNOWN_MODEL, 'probe');
  const oversized =
    models === null || models.length === 0
      ? unverified('no discovered model available for an oversized-prompt request')
      : await probeError(settings, models[0]!, 'x'.repeat(32_000));

  return {
    'GET /v1/models response shape and model id format': withoutAuth.observation,
    'Streaming chunk shape and finish reasons': stream.chunkShape,
    'Final usage/timings chunk': stream.usage,
    'reasoning_content behavior': stream.reasoning,
    'Context length discovery (/props and router mode)': props,
    'Tokenize endpoint availability': verified(
      `/tokenize: ${tokenize.detail}; /v1/tokenize: ${tokenizeV1.detail}`,
    ),
    'Authentication with LLAMA_API_KEY': withAuth.observation,
    'Authentication without LLAMA_API_KEY': withoutAuth.observation,
    'Unknown-model error response': unknown,
    'Oversized-prompt error response': oversized,
    'Multi-model discovery':
      models === null
        ? unverified('no usable model list discovered')
        : verified(`${models.length} model id(s) discovered`),
    'Multi-model/router behavior':
      models !== null && models.length > 1
        ? unverified(
            `${models.length} model ids discovered; per-model router/context behavior not exercised`,
          )
        : unverified('multiple models/router mode not established by this probe'),
    'Streaming finish reasons': stream.finish,
  };
}

function renderNotes(observations: Observations, live: boolean): string {
  const rows = Object.entries(observations)
    .map(
      ([item, observation]) =>
        `| ${item} | **${observation.status}** | ${observation.detail.replaceAll('|', '\\|')} |`,
    )
    .join('\n');
  return `# llama.cpp provider notes\n\n> Live probe: ${live ? 'run against the configured LLAMA_BASE_URL; raw payloads and credentials are intentionally omitted.' : '**NOT RUN — LLAMA_BASE_URL is not set.** Every live item is UNVERIFIED; no behavior is guessed.'}\n> The deterministic HTTP fixture used by tests is a test double, not live-provider evidence.\n\n## Live observation register\n\n| Item | Status | Observation |\n| --- | --- | --- |\n${rows}\n\n## Deterministic mock fixture (verified test double only)\n\n- **verified:** \`GET /v1/models\` returns \`data[]\` with string ids and a numeric \`context_length\` fixture value.\n- **verified:** streaming fixtures use OpenAI-compatible \`choices[0].delta.content\`, separate \`delta.reasoning_content\`, \`finish_reason\`, final usage/timings metadata, and \`data: [DONE]\`.\n- **verified:** the fixture can return deterministic malformed chunks, HTTP failures, stalled streams, and cancellation gates for tests.\n- **UNVERIFIED:** these fixture choices do not establish what any live llama.cpp version or router does.\n\n## Limitations\n\n- Context budgeting and tokenization remain UNVERIFIED until a live probe establishes the endpoint and response shape; Phase 3 must not assume a tokenize endpoint or per-model context length.\n- Reasoning output depends on the model and llama.cpp \`--reasoning-format\` configuration; absence in one probe is not proof of universal absence.\n- The oversized-prompt probe is bounded and may not exceed a large live context; a successful response is not evidence that oversized prompts are accepted generally.\n- No credentials, raw upstream bodies, message contents, stack traces, or filesystem paths are written to this file.\n`;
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

main().catch((error: unknown) => {
  // Do not print arbitrary fetch/upstream errors: they can contain URLs or
  // credentials. Configuration validation messages contain field paths only.
  const message =
    error instanceof ConfigError ? error.message : 'unexpected probe failure (details withheld)';
  console.error(`probe:provider: FAIL — ${message}`);
  process.exitCode = 1;
});
