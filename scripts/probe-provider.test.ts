import { afterEach, describe, expect, it } from 'vitest';

import { format } from 'prettier';

import type { ProviderSettings } from '../server/src/config';
import {
  chatChunk,
  startMockProvider,
  writeProviderData,
  type RunningMockProvider,
} from '../server/src/testing/mock-provider';
import {
  boundDetail,
  liveObservations,
  probeStream,
  renderNotes,
  sanitizeNoteField,
  type Observations,
} from './probe-provider';

let mock: RunningMockProvider | undefined;

afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

function settings(baseUrl: string, timeoutMs = 1_000): ProviderSettings {
  return {
    baseUrl,
    timeoutMs,
    defaultContextTokens: 4_096,
    maxOutputTokens: 8,
  };
}

function statuses(observations: Observations): string[] {
  return Object.values(observations).map((observation) => observation.status);
}

/** A test deadline, not a sleep: the awaited condition must actually occur. */
async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

describe('probe-provider truthfulness', () => {
  it('marks every observation UNVERIFIED when the endpoint port is closed', async () => {
    // Reserve a port, then close it so connections are refused.
    mock = await startMockProvider();
    const baseUrl = mock.baseUrl;
    await mock.close();
    mock = undefined;

    const observations = await liveObservations(settings(baseUrl, 500));
    expect(statuses(observations)).toEqual(Object.values(observations).map(() => 'UNVERIFIED'));
    expect(statuses(observations)).not.toContain('verified');
  });

  it('marks stream observations UNVERIFIED for an empty 200 SSE response', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end();
      },
    });
    const result = await probeStream(settings(mock.baseUrl), 'mock-model');

    expect(result.facts.sawChunk).toBe(false);
    expect(result.chunkShape.status).toBe('UNVERIFIED');
    expect(result.finish.status).toBe('UNVERIFIED');
    expect(result.usage.status).toBe('UNVERIFIED');
    expect(result.reasoning.status).toBe('UNVERIFIED');
  });

  it('marks a stream that ends without a terminal chunk or [DONE] as partial/UNVERIFIED', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        // Chunks with content but no finish_reason and no [DONE]: EOF alone
        // is not a clean completion.
        writeProviderData(response, chatChunk({ content: 'hi' }));
        response.end();
      },
    });
    const result = await probeStream(settings(mock.baseUrl), 'mock-model');

    expect(result.facts.sawChunk).toBe(true);
    expect(result.facts.cleanFinish).toBe(false);
    expect(result.chunkShape.status).toBe('UNVERIFIED');
    expect(result.chunkShape.detail).toContain('partial stream');
    expect(result.finish.status).toBe('UNVERIFIED');
    expect(result.usage.status).toBe('UNVERIFIED');
    expect(result.reasoning.status).toBe('UNVERIFIED');
  });

  it('marks a stream that stalls after chunks as partial/UNVERIFIED on timeout', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'hi' }));
        // Held open: the probe deadline fires mid-stream.
      },
    });
    const result = await probeStream(settings(mock.baseUrl, 300), 'mock-model');

    expect(result.facts.sawChunk).toBe(true);
    expect(result.facts.timedOut).toBe(true);
    expect(result.facts.cleanFinish).toBe(false);
    expect(result.chunkShape.status).toBe('UNVERIFIED');
    expect(result.finish.status).toBe('UNVERIFIED');
    expect(result.usage.status).toBe('UNVERIFIED');
    expect(result.usage.detail).toContain('partial stream');
    expect(result.reasoning.status).toBe('UNVERIFIED');
  });

  it('exercises every discovered model and reports sanitized per-model observations', async () => {
    mock = await startMockProvider({
      models: ['alpha', 'beta', 'gamma'],
      onStream: (request, response) => {
        const body = request.body as { model?: string };
        const finish = body.model === 'beta' ? 'length' : 'stop';
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(
          response,
          chatChunk(
            body.model === 'gamma'
              ? { content: 'hi', reasoning_content: 'think' }
              : { content: 'hi' },
            finish,
          ),
        );
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));

    const streams = mock.requests.filter(
      (request) => request.url === '/v1/chat/completions' && request.method === 'POST',
    );
    // One stream probe per discovered model (plus unknown-model and
    // oversized-prompt error probes, which use stream: false).
    const streamProbes = streams.filter((request) => {
      const body = request.body as { stream?: boolean; model?: string };
      return body.stream === true;
    });
    expect(streamProbes.map((request) => (request.body as { model: string }).model).sort()).toEqual(
      ['alpha', 'beta', 'gamma'],
    );

    const multi = observations['Multi-model/router behavior'];
    expect(multi?.status).toBe('verified');
    expect(multi?.detail).toContain('alpha');
    expect(multi?.detail).toContain('beta');
    expect(multi?.detail).toContain('gamma');
    expect(multi?.detail).toContain('length');
    expect(observations['Multi-model discovery']?.status).toBe('verified');
  });

  it('keeps multi-model behavior UNVERIFIED when some models cannot be exercised', async () => {
    mock = await startMockProvider({
      models: ['alpha', 'beta'],
      onStream: (request, response) => {
        const body = request.body as { model?: string };
        if (body.model === 'beta') {
          response.writeHead(500, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: 'nope' }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'hi' }, 'stop'));
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));

    expect(observations['Multi-model/router behavior']?.status).toBe('UNVERIFIED');
    expect(observations['Multi-model/router behavior']?.detail).toContain('partially UNVERIFIED');
  });

  it('sanitizes a malicious finish_reason before it reaches the notes', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(
          response,
          chatChunk({ content: 'hi' }, 'stop|\n| **injected** [link](https://evil.example) `x`'),
        );
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    const result = await probeStream(settings(mock.baseUrl), 'mock-model');

    expect(result.finish.status).toBe('verified');
    expect(result.finish.detail).not.toContain('\n');
    expect(result.finish.detail).not.toContain('| **injected**');
    expect(result.finish.detail).toContain('\\|');

    // The rendered Markdown table keeps exactly one row per register item.
    const observations = await liveObservations(settings(mock.baseUrl));
    const notes = renderNotes(observations, true);
    const rows = notes.split('\n').filter((line) => line.startsWith('| '));
    // Header + separator + one row per observation item.
    expect(rows.length).toBe(2 + Object.keys(observations).length);
  });

  it('sanitizeNoteField strips control characters, bounds length, and escapes Markdown/HTML', () => {
    const sanitized = sanitizeNoteField('a\nb\rc\td|*_[`]', 120);
    expect(sanitized).not.toContain('\n');
    expect(sanitized).not.toContain('\r');
    expect(sanitized).not.toContain('\t');
    expect(sanitized).toContain('\\|');
    expect(sanitized).toContain('\\*');
    expect(sanitizeNoteField('x'.repeat(500), 10).length).toBeLessThanOrEqual(12);

    const html = sanitizeNoteField('<script>alert(1)</script>&<img src=x>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp;');
  });

  it('escapes HTML/Markdown injection out of the final formatted document', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(
          response,
          chatChunk(
            { content: 'hi' },
            '<script>alert(1)</script>&<img src=x onerror=alert(1)>|**bold**',
          ),
        );
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));
    // The final document is the prettier-formatted output main() writes.
    const document = await format(renderNotes(observations, true), {
      parser: 'markdown',
      printWidth: 100,
      endOfLine: 'lf',
    });
    expect(document).not.toContain('<script');
    expect(document).not.toContain('<img');
    expect(document).not.toContain('| **bold**');
    expect(document).toContain('&lt;script&gt;');
    expect(document).toContain('&amp;');
  });

  it('stops at the terminal chunk and closes a held-open upstream instead of timing out', async () => {
    let markClosed!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.on('close', () => markClosed());
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'hi' }, 'stop'));
        // Held open: no [DONE], no EOF. The probe must stop at the terminal
        // chunk rather than wait for the 5s deadline.
      },
    });
    const result = await probeStream(settings(mock.baseUrl, 5_000), 'mock-model');

    expect(result.facts.cleanFinish).toBe(true);
    expect(result.facts.timedOut).toBe(false);
    expect(result.finish.status).toBe('verified');
    expect(result.finish.detail).toContain('stop');
    await withDeadline(upstreamClosed, 2_000, 'upstream close after terminal chunk');
  });

  it('ignores lines sharing the same network buffer after the terminal chunk', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        // Terminal chunk and a late line in ONE write: the late line shares
        // the buffer and must never be consumed.
        response.write(
          `data: ${JSON.stringify(chatChunk({ content: 'hi' }, 'stop'))}\n\n` +
            `data: ${JSON.stringify(chatChunk({ content: 'LATE', reasoning_content: 'late' }, 'length'))}\n\n`,
        );
        response.end();
      },
    });
    const result = await probeStream(settings(mock.baseUrl), 'mock-model');

    expect(result.facts.finishes).toEqual(['stop']);
    expect(result.facts.sawReasoning).toBe(false);
    expect(result.finish.detail).toContain('stop');
    expect(result.finish.detail).not.toContain('length');
  });

  it('boundDetail caps total note length with truncation reporting', () => {
    const capped = boundDetail('x'.repeat(5_000));
    expect(capped.length).toBeLessThanOrEqual(2_020);
    expect(capped).toContain('[truncated]');
    expect(boundDetail('short')).toBe('short');
  });

  it('keeps principal rows UNVERIFIED on a single-model HTTP 500 and records a verified-negative row', async () => {
    mock = await startMockProvider({
      models: ['mock-model'],
      onStream: (_request, response) => {
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'upstream exploded' } }));
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));

    // An HTTP error is not clean stream evidence for the principal rows.
    expect(observations['Streaming chunk shape and finish reasons']?.status).toBe('UNVERIFIED');
    expect(observations['Streaming finish reasons']?.status).toBe('UNVERIFIED');
    expect(observations['Final usage/timings chunk']?.status).toBe('UNVERIFIED');
    expect(observations['reasoning_content behavior']?.status).toBe('UNVERIFIED');
    // The negative observation is recorded in its own explicit row.
    const errorRow = observations['Streaming endpoint error responses'];
    expect(errorRow?.status).toBe('verified');
    expect(errorRow?.detail).toContain('HTTP 500');
    // Raw upstream bodies never reach the notes.
    expect(JSON.stringify(observations)).not.toContain('upstream exploded');
  });

  it('keeps aggregate finish UNVERIFIED when clean models report no finish_reason', async () => {
    mock = await startMockProvider({
      models: ['alpha', 'beta'],
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        // Clean [DONE] completion with no finish_reason anywhere.
        writeProviderData(response, chatChunk({ content: 'hi' }));
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));

    const finish = observations['Streaming finish reasons'];
    expect(finish?.status).toBe('UNVERIFIED');
    expect(finish?.detail).toContain('no finish_reason');
    // Clean completion still verifies the shape row.
    expect(observations['Streaming chunk shape and finish reasons']?.status).toBe('verified');
  });

  it('bounds aggregate probe time with many stalling models and reports overflow truthfully', async () => {
    mock = await startMockProvider({
      models: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10'],
      onStream: (request, response) => {
        const body = request.body as { stream?: boolean };
        if (body.stream === false) {
          // Error probes answer quickly; only stream probes stall.
          response.writeHead(404, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: 'nope' }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'x' }));
        // Every stream probe stalls after one chunk.
      },
    });
    const start = Date.now();
    const observations = await liveObservations(settings(mock.baseUrl, 500));
    const elapsed = Date.now() - start;

    // Unbounded sequential probing would take ~10×500ms for the stream phase
    // alone; the aggregate budget is max(2×500, 500) = 1000ms.
    expect(elapsed).toBeLessThan(3_000);
    const streamProbeCount = mock.requests.filter(
      (request) =>
        request.url === '/v1/chat/completions' &&
        (request.body as { stream?: boolean }).stream === true,
    ).length;
    expect(streamProbeCount).toBeLessThanOrEqual(4);

    const multi = observations['Multi-model/router behavior'];
    expect(multi?.status).toBe('UNVERIFIED');
    expect(multi?.detail).toContain('not probed');
    expect(multi?.detail).toContain('m10');
    const finish = observations['Streaming finish reasons'];
    expect(finish?.status).toBe('UNVERIFIED');
    expect(finish?.detail).toContain('not probed');
  });

  it('caps the number of models probed and reports clean-model overflow explicitly', async () => {
    mock = await startMockProvider({
      models: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'hi' }, 'stop'));
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));

    const streamProbeCount = mock.requests.filter(
      (request) =>
        request.url === '/v1/chat/completions' &&
        (request.body as { stream?: boolean }).stream === true,
    ).length;
    expect(streamProbeCount).toBe(4);

    // Overflow models are named and UNVERIFIED, not silently omitted.
    const multi = observations['Multi-model/router behavior'];
    expect(multi?.status).toBe('UNVERIFIED');
    expect(multi?.detail).toContain('m5');
    expect(multi?.detail).toContain('m6');
    const finish = observations['Streaming finish reasons'];
    expect(finish?.status).toBe('UNVERIFIED');
    expect(finish?.detail).toContain('not probed');
  });

  it('aggregates differing second-model evidence into the principal rows', async () => {
    mock = await startMockProvider({
      models: ['alpha', 'beta'],
      onStream: (request, response) => {
        const body = request.body as { model?: string };
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (body.model === 'beta') {
          // Different finish reason, usage metadata, and no reasoning.
          writeProviderData(response, chatChunk({ content: 'b' }, 'length'));
          writeProviderData(response, { choices: [], usage: { total_tokens: 2 } });
        } else {
          writeProviderData(
            response,
            chatChunk({ content: 'a', reasoning_content: 'think' }, 'stop'),
          );
        }
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));

    const finish = observations['Streaming finish reasons'];
    expect(finish?.status).toBe('verified');
    expect(finish?.detail).toContain('alpha');
    expect(finish?.detail).toContain('beta');
    expect(finish?.detail).toContain('stop');
    expect(finish?.detail).toContain('length');

    const usage = observations['Final usage/timings chunk'];
    expect(usage?.status).toBe('verified');
    expect(usage?.detail).toContain('alpha');
    expect(usage?.detail).toContain('beta');

    // Reasoning differed per model: alpha observed it, beta did not, so the
    // aggregate claim stays UNVERIFIED with per-model evidence preserved.
    const reasoning = observations['reasoning_content behavior'];
    expect(reasoning?.status).toBe('UNVERIFIED');
    expect(reasoning?.detail).toContain('alpha');
    expect(reasoning?.detail).toContain('beta');

    const chunkShape = observations['Streaming chunk shape and finish reasons'];
    expect(chunkShape?.status).toBe('verified');
    expect(chunkShape?.detail).toContain('alpha');
    expect(chunkShape?.detail).toContain('beta');
  });

  it('does not count a partial second model as exercised and keeps rows UNVERIFIED', async () => {
    mock = await startMockProvider({
      models: ['alpha', 'beta'],
      onStream: (request, response) => {
        const body = request.body as { model?: string };
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (body.model === 'beta') {
          writeProviderData(response, chatChunk({ content: 'b' }));
          // Held open: beta's stream never completes cleanly.
          return;
        }
        writeProviderData(response, chatChunk({ content: 'a' }, 'stop'));
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl, 300));

    const multi = observations['Multi-model/router behavior'];
    expect(multi?.status).toBe('UNVERIFIED');
    expect(multi?.detail).toContain('clean observable stream');
    expect(observations['Streaming finish reasons']?.status).toBe('UNVERIFIED');
    expect(observations['Final usage/timings chunk']?.status).toBe('UNVERIFIED');
  });

  it('keeps the deadline active through a stalled body and marks the probe UNVERIFIED', async () => {
    mock = await startMockProvider({
      onModels: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        // Headers plus a partial body, then the response is held open.
        response.write('{"data":[{"id":"mock-model"}]');
      },
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const observations = await Promise.race([
        liveObservations(settings(mock.baseUrl, 300)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('probe hung on a stalled body')), 10_000);
        }),
      ]);
      const models = observations['GET /v1/models response shape and model id format'];
      expect(models?.status).toBe('UNVERIFIED');
      expect(models?.detail).toContain('deadline expired');
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  });

  it('marks the model list UNVERIFIED when the /v1/models body exceeds the read bound', async () => {
    mock = await startMockProvider({
      onModels: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write('{"data":[{"id":"mock-model","padding":"');
        response.write('x'.repeat(300_000));
        response.end('"}]}');
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));

    expect(observations['GET /v1/models response shape and model id format']?.status).toBe(
      'UNVERIFIED',
    );
    expect(observations['Multi-model discovery']?.status).toBe('UNVERIFIED');
  });

  it('stops reading an endless SSE stream at the bound/timeout and stays truthful', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const pump = setInterval(() => {
          if (response.writableEnded || response.destroyed) {
            clearInterval(pump);
            return;
          }
          writeProviderData(response, chatChunk({ content: 'x'.repeat(1_000) }));
        }, 5);
        response.on('close', () => clearInterval(pump));
      },
    });
    // The stream never finishes: the probe must resolve (via its deadline or
    // buffer bound) and must not claim verified finish behavior.
    const result = await probeStream(settings(mock.baseUrl, 400), 'mock-model');
    expect(result.finish.status).toBe('UNVERIFIED');
    expect(result.facts.timedOut || result.facts.truncated).toBe(true);
  });

  /**
   * Runs `run` with global fetch replaced by an upstream that answers with the
   * given chunks (one read per chunk) and then either closes (EOF) or holds
   * the stream open, so bound behavior is deterministic instead of depending
   * on TCP segmentation. `onCancel` fires only if the probe cancels the reader.
   */
  async function withChunkedUpstream(
    chunks: readonly Uint8Array[],
    onCancel: () => void,
    run: () => Promise<void>,
    options: { close?: boolean } = {},
  ): Promise<void> {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (options.close === true) controller.close();
        // Otherwise held open: only client-side cancellation can close it.
      },
      cancel: onCancel,
    });
    const original = globalThis.fetch;
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      )) as typeof fetch;
    try {
      await run();
    } finally {
      globalThis.fetch = original;
    }
  }

  async function withSingleReadUpstream(
    chunk: Uint8Array,
    onCancel: () => void,
    run: () => Promise<void>,
  ): Promise<void> {
    return withChunkedUpstream([chunk], onCancel, run);
  }

  /** Terminal chunk JSON padded with ASCII content to an exact byte length. */
  function terminalJsonOfLength(targetBytes: number): string {
    const base = JSON.stringify(chatChunk({ content: '' }, 'stop')).length;
    const json = JSON.stringify(chatChunk({ content: 'x'.repeat(targetBytes - base) }, 'stop'));
    if (json.length !== targetBytes) throw new Error('terminal padding math wrong');
    return json;
  }

  /** Chunks of repeated empty CRLF data lines (`data:\r\n`), one read per chunk. */
  function emptyCrlfDataLineChunks(totalLines: number, linesPerChunk = 1000): Uint8Array[] {
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [];
    let remaining = totalLines;
    while (remaining > 0) {
      const count = Math.min(linesPerChunk, remaining);
      chunks.push(encoder.encode('data:\r\n'.repeat(count)));
      remaining -= count;
    }
    return chunks;
  }

  it('honors a terminal chunk coalesced with oversized late lines in a single read', async () => {
    // One read holds a valid terminal chunk followed by >1MB of late lines.
    // The terminal event must be honored and every later byte ignored,
    // instead of the whole read being rejected by the buffer bound first.
    let upstreamCancelled = false;
    const terminal = `data: ${JSON.stringify(chatChunk({ content: 'final' }, 'stop'))}\n\n`;
    const lateLine = `data: ${JSON.stringify(chatChunk({ content: 'LATE', reasoning_content: 'late' }, 'length'))}\n\n`;
    const giant = new TextEncoder().encode(
      terminal + lateLine.repeat(Math.ceil(1_100_000 / lateLine.length)),
    );
    await withSingleReadUpstream(
      giant,
      () => {
        upstreamCancelled = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.cleanFinish).toBe(true);
        expect(result.facts.timedOut).toBe(false);
        expect(result.facts.truncated).toBe(false);
        expect(result.facts.finishes).toEqual(['stop']);
        expect(result.facts.sawReasoning).toBe(false);
        expect(result.finish.status).toBe('verified');
        expect(result.finish.detail).toContain('stop');
        expect(result.finish.detail).not.toContain('length');
      },
    );
    expect(upstreamCancelled).toBe(true);
  });

  it('still truncates an oversized unparsed leftover with no earlier terminal event', async () => {
    // One read of >1MB with no newline: nothing is parsed, so the leftover
    // bound must still fail safely and close the upstream.
    let upstreamCancelled = false;
    const giant = new TextEncoder().encode(`data: ${'x'.repeat(1_100_000)}`);
    await withSingleReadUpstream(
      giant,
      () => {
        upstreamCancelled = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(true);
        expect(result.facts.cleanFinish).toBe(false);
        expect(result.chunkShape.status).toBe('UNVERIFIED');
        expect(result.finish.status).toBe('UNVERIFIED');
      },
    );
    expect(upstreamCancelled).toBe(true);
  });

  it('still truncates an oversized complete event with no earlier terminal event', async () => {
    // One read holding a single >1MB data event (newline-terminated) and no
    // terminal: the per-event bound must still fail safely.
    let upstreamCancelled = false;
    const giant = new TextEncoder().encode(`data: ${'x'.repeat(1_100_000)}\n\n`);
    await withSingleReadUpstream(
      giant,
      () => {
        upstreamCancelled = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(true);
        expect(result.facts.cleanFinish).toBe(false);
        expect(result.chunkShape.status).toBe('UNVERIFIED');
        expect(result.finish.status).toBe('UNVERIFIED');
      },
    );
    expect(upstreamCancelled).toBe(true);
  });

  it('records default-fixture 404 JSON as negative evidence, not verified availability', async () => {
    // The default fixture answers /props and /tokenize with 404 JSON; that is
    // negative evidence only and must never read as verified availability.
    mock = await startMockProvider();
    const observations = await liveObservations(settings(mock.baseUrl));

    const props = observations['Context length discovery (/props and router mode)'];
    expect(props?.status).toBe('UNVERIFIED');
    expect(props?.detail).toContain('HTTP 404');
    expect(props?.detail).toContain('negative evidence');

    const tokenize = observations['Tokenize endpoint availability'];
    expect(tokenize?.status).toBe('UNVERIFIED');
    expect(tokenize?.detail).toContain('HTTP 404');
    expect(tokenize?.detail).toContain('negative evidence');
  });

  it('keeps availability UNVERIFIED for wrong-shape 200 responses', async () => {
    mock = await startMockProvider({
      onOther: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ unexpected: true }));
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));

    const props = observations['Context length discovery (/props and router mode)'];
    expect(props?.status).toBe('UNVERIFIED');
    expect(props?.detail).toContain('n_ctx not discovered');

    const tokenize = observations['Tokenize endpoint availability'];
    expect(tokenize?.status).toBe('UNVERIFIED');
    expect(tokenize?.detail).toContain('expected an object with a tokens array');
  });

  it('keeps availability UNVERIFIED when the body exceeds the probe read bound', async () => {
    mock = await startMockProvider({
      onOther: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ n_ctx: 4_096, padding: 'x'.repeat(300_000) }));
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));

    const props = observations['Context length discovery (/props and router mode)'];
    expect(props?.status).toBe('UNVERIFIED');
    expect(props?.detail).toContain('exceeded the probe read bound');

    const tokenize = observations['Tokenize endpoint availability'];
    expect(tokenize?.status).toBe('UNVERIFIED');
    expect(tokenize?.detail).toContain('exceeded the probe read bound');
  });

  it('verifies availability only for HTTP success with the expected payload shape', async () => {
    mock = await startMockProvider({
      onOther: (request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        if (request.url === '/props') {
          response.end(JSON.stringify({ n_ctx: 4_096, n_batch: 512 }));
          return;
        }
        response.end(JSON.stringify({ tokens: [1, 2, 3] }));
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));

    const props = observations['Context length discovery (/props and router mode)'];
    expect(props?.status).toBe('verified');
    expect(props?.detail).toContain('n_ctx number (4096)');

    const tokenize = observations['Tokenize endpoint availability'];
    expect(tokenize?.status).toBe('verified');
    expect(tokenize?.detail).toContain('tokens array observed (3 entries)');
  });

  it('truncates on an oversized comment line even when a valid terminal follows in the same read', async () => {
    // Every complete line counts toward the bound before it is discarded: an
    // oversized comment cannot bypass the cap, and the later valid terminal
    // cannot retroactively make the stream clean.
    let upstreamCancelled = false;
    const comment = `:${'x'.repeat(1_100_000)}\n\n`;
    const terminal = `data: ${JSON.stringify(chatChunk({ content: 'final' }, 'stop'))}\n\n`;
    const giant = new TextEncoder().encode(comment + terminal);
    await withSingleReadUpstream(
      giant,
      () => {
        upstreamCancelled = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(true);
        expect(result.facts.cleanFinish).toBe(false);
        expect(result.finish.status).toBe('UNVERIFIED');
      },
    );
    expect(upstreamCancelled).toBe(true);
  });

  it('truncates on an oversized non-data field even when a valid terminal follows in the same read', async () => {
    let upstreamCancelled = false;
    const field = `event: ${'x'.repeat(1_100_000)}\n\n`;
    const terminal = `data: ${JSON.stringify(chatChunk({ content: 'final' }, 'stop'))}\n\n`;
    const giant = new TextEncoder().encode(field + terminal);
    await withSingleReadUpstream(
      giant,
      () => {
        upstreamCancelled = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(true);
        expect(result.facts.cleanFinish).toBe(false);
        expect(result.finish.status).toBe('UNVERIFIED');
      },
    );
    expect(upstreamCancelled).toBe(true);
  });

  it('enforces the probe cap in UTF-8 wire bytes for multibyte complete lines and data payloads', async () => {
    // 400k € characters are 400k UTF-16 code units but ~1.2MB of wire bytes:
    // under UTF-16 accounting this line would pass the 1MB cap.
    let upstreamCancelled = false;
    const line = `data: ${JSON.stringify(chatChunk({ content: '€'.repeat(400_000) }))}\n\n`;
    const terminal = `data: ${JSON.stringify(chatChunk({}, 'stop'))}\n\n`;
    const giant = new TextEncoder().encode(line + terminal);
    await withSingleReadUpstream(
      giant,
      () => {
        upstreamCancelled = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(true);
        expect(result.facts.cleanFinish).toBe(false);
        expect(result.chunkShape.status).toBe('UNVERIFIED');
      },
    );
    expect(upstreamCancelled).toBe(true);
  });

  it('enforces the probe leftover cap in UTF-8 wire bytes for multibyte content', async () => {
    // 400k € with no newline: ~1.2MB of wire bytes left unparsed (400k units
    // under UTF-16 accounting, which would not trip the cap and would instead
    // hang until the deadline).
    let upstreamCancelled = false;
    const giant = new TextEncoder().encode(`data: ${'€'.repeat(400_000)}`);
    await withSingleReadUpstream(
      giant,
      () => {
        upstreamCancelled = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 800), 'mock-model');
        expect(result.facts.truncated).toBe(true);
        expect(result.facts.timedOut).toBe(false);
        expect(result.chunkShape.status).toBe('UNVERIFIED');
      },
    );
    expect(upstreamCancelled).toBe(true);
  });

  async function propsRowFor(nCtx: number) {
    mock = await startMockProvider({
      onOther: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ n_ctx: nCtx }));
      },
    });
    const observations = await liveObservations(settings(mock.baseUrl));
    return observations['Context length discovery (/props and router mode)'];
  }

  it('keeps context discovery UNVERIFIED for a zero n_ctx', async () => {
    const props = await propsRowFor(0);
    expect(props?.status).toBe('UNVERIFIED');
    expect(props?.detail).toContain('not a positive integer');
  });

  it('keeps context discovery UNVERIFIED for a negative n_ctx', async () => {
    const props = await propsRowFor(-5);
    expect(props?.status).toBe('UNVERIFIED');
    expect(props?.detail).toContain('not a positive integer');
  });

  it('keeps context discovery UNVERIFIED for a fractional n_ctx', async () => {
    const props = await propsRowFor(4096.5);
    expect(props?.status).toBe('UNVERIFIED');
    expect(props?.detail).toContain('not a positive integer');
  });

  it('honors the cumulative data-event cap at the exact CRLF wire-byte boundary across reads', async () => {
    // 499,000 empty CRLF data lines (2 wire bytes of data payload each) plus a
    // terminal data line padded so the cumulative data payload lands on
    // exactly 1,000,000 wire bytes: the cap (strictly greater) must not trip
    // and the terminal must be honored.
    const CAP = 1_000_000;
    const emptyLines = 499_000;
    const terminalJson = terminalJsonOfLength(CAP - emptyLines * 2 - 2);
    const chunks = [
      ...emptyCrlfDataLineChunks(emptyLines),
      new TextEncoder().encode(`data: ${terminalJson}\r\n\r\n`),
    ];
    let upstreamCancelled = false;
    await withChunkedUpstream(
      chunks,
      () => {
        upstreamCancelled = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(false);
        expect(result.facts.cleanFinish).toBe(true);
        expect(result.facts.finishes).toEqual(['stop']);
        expect(result.finish.status).toBe('verified');
      },
    );
    expect(upstreamCancelled).toBe(true);
  }, 30_000);

  it('trips the cumulative data-event cap one empty CRLF line past the wire-byte boundary', async () => {
    const CAP = 1_000_000;
    const emptyLines = 499_001;
    const terminalJson = terminalJsonOfLength(CAP - 499_000 * 2 - 2);
    const chunks = [
      ...emptyCrlfDataLineChunks(emptyLines),
      new TextEncoder().encode(`data: ${terminalJson}\r\n\r\n`),
    ];
    let upstreamCancelled = false;
    await withChunkedUpstream(
      chunks,
      () => {
        upstreamCancelled = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(true);
        expect(result.facts.cleanFinish).toBe(false);
        expect(result.finish.status).toBe('UNVERIFIED');
      },
    );
    expect(upstreamCancelled).toBe(true);
  }, 30_000);

  it('trips the cumulative data-event cap during repeated empty CRLF data lines alone', async () => {
    // 500,001 empty CRLF data lines = 1,000,002 wire bytes of data payload:
    // the cap trips at line 500,001, before EOF and before any terminal. The
    // stream is held open so the reader cancel is observable.
    let upstreamCancelled = false;
    await withChunkedUpstream(
      emptyCrlfDataLineChunks(500_001),
      () => {
        upstreamCancelled = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(true);
        expect(result.facts.cleanFinish).toBe(false);
        expect(result.chunkShape.status).toBe('UNVERIFIED');
      },
    );
    expect(upstreamCancelled).toBe(true);
  }, 30_000);

  it('accounts CRLF comment lines at the exact complete-line wire-byte boundary', async () => {
    const CAP = 1_000_000;
    const encoder = new TextEncoder();
    const terminal = `data: ${JSON.stringify(chatChunk({ content: 'hi' }, 'stop'))}\n\n`;

    // Boundary: comment content of CAP-2 bytes + CRLF = exactly CAP wire bytes
    // in its own read: not over the cap, and the later terminal is honored.
    let cancelledBoundary = false;
    await withChunkedUpstream(
      [encoder.encode(`:${'x'.repeat(CAP - 3)}\r\n`), encoder.encode(terminal)],
      () => {
        cancelledBoundary = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(false);
        expect(result.facts.cleanFinish).toBe(true);
        expect(result.finish.status).toBe('verified');
      },
    );
    expect(cancelledBoundary).toBe(true);

    // Just over: one more content byte -> CAP+1 wire bytes -> truncated.
    let cancelledOver = false;
    await withChunkedUpstream(
      [encoder.encode(`:${'x'.repeat(CAP - 2)}\r\n`), encoder.encode(terminal)],
      () => {
        cancelledOver = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(true);
        expect(result.facts.cleanFinish).toBe(false);
      },
    );
    expect(cancelledOver).toBe(true);
  });

  it('accounts CRLF non-data field lines at the exact complete-line wire-byte boundary', async () => {
    const CAP = 1_000_000;
    const encoder = new TextEncoder();
    const terminal = `data: ${JSON.stringify(chatChunk({ content: 'hi' }, 'stop'))}\n\n`;

    // Boundary: 'event: ' (7 bytes) + CAP-9 content bytes + CRLF = CAP wire bytes.
    let cancelledBoundary = false;
    await withChunkedUpstream(
      [encoder.encode(`event: ${'x'.repeat(CAP - 9)}\r\n`), encoder.encode(terminal)],
      () => {
        cancelledBoundary = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(false);
        expect(result.facts.cleanFinish).toBe(true);
        expect(result.finish.status).toBe('verified');
      },
    );
    expect(cancelledBoundary).toBe(true);

    // Just over: CAP+1 wire bytes -> truncated.
    let cancelledOver = false;
    await withChunkedUpstream(
      [encoder.encode(`event: ${'x'.repeat(CAP - 8)}\r\n`), encoder.encode(terminal)],
      () => {
        cancelledOver = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(true);
        expect(result.facts.cleanFinish).toBe(false);
      },
    );
    expect(cancelledOver).toBe(true);
  });

  it('honors a valid terminal line exactly at the cap with no trailing LF at EOF', async () => {
    // The unterminated EOF line's wire bytes are exactly CAP: zero terminator
    // bytes may be added, so the terminal must be honored rather than rejected
    // by a phantom newline byte.
    const CAP = 1_000_000;
    const line = `data: ${terminalJsonOfLength(CAP - 6)}`;
    let upstreamCancelled = false;
    await withChunkedUpstream(
      [new TextEncoder().encode(line)],
      () => {
        upstreamCancelled = true;
      },
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(false);
        expect(result.facts.cleanFinish).toBe(true);
        expect(result.facts.finishes).toEqual(['stop']);
        expect(result.finish.status).toBe('verified');
      },
      { close: true },
    );
    // EOF already closed the stream, so no reader cancel is expected.
    expect(upstreamCancelled).toBe(false);
  });

  it('rejects a terminal line one wire byte over the cap at EOF', async () => {
    const CAP = 1_000_000;
    const line = `data: ${terminalJsonOfLength(CAP - 5)}`;
    await withChunkedUpstream(
      [new TextEncoder().encode(line)],
      () => undefined,
      async () => {
        const result = await probeStream(settings('http://127.0.0.1:9', 5_000), 'mock-model');
        expect(result.facts.truncated).toBe(true);
        expect(result.facts.cleanFinish).toBe(false);
        expect(result.finish.status).toBe('UNVERIFIED');
      },
      { close: true },
    );
  });
});
