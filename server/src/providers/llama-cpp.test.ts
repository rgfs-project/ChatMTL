import { afterEach, describe, expect, it } from 'vitest';

import { ErrorCode } from '@shared/errors';

import { ProviderError, providerErrorToAppError } from './errors';
import { LlamaCppProvider } from './llama-cpp';
import {
  chatChunk,
  startMockProvider,
  writeProviderData,
  type RunningMockProvider,
} from '../testing/mock-provider';

let mock: RunningMockProvider | undefined;

afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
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

function provider(options: { apiKey?: string; timeoutMs?: number } = {}): LlamaCppProvider {
  if (mock === undefined) throw new Error('mock provider is not started');
  return new LlamaCppProvider({
    baseUrl: mock.baseUrl,
    apiKey: options.apiKey,
    timeoutMs: options.timeoutMs ?? 1_000,
    maxOutputTokens: 37,
  });
}

describe('LlamaCppProvider', () => {
  it('discovers and validates models while stripping upstream fields', async () => {
    mock = await startMockProvider({ apiKey: 'test-secret' });
    const models = await provider({ apiKey: 'test-secret' }).listModels();

    expect(models).toEqual([
      { id: 'mock-model', contextLength: 8192 },
      { id: 'mock-other', contextLength: 8192 },
    ]);
    expect(JSON.stringify(models)).not.toContain('mock-upstream-owner');
    expect(mock.requests[0]?.headers.authorization).toBe('Bearer test-secret');
  });

  it('normalizes authentication/upstream failure without credentials or bodies', async () => {
    mock = await startMockProvider({ apiKey: 'correct-secret' });
    const error = await provider({ apiKey: 'wrong-secret' })
      .listModels()
      .then(
        () => null,
        (reason: unknown) => reason,
      );

    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).code).toBe(ErrorCode.PROVIDER_ERROR);
    expect((error as Error).message).not.toContain('wrong-secret');
    expect((error as Error).message).not.toContain('upstream-auth-secret');
    const appError = providerErrorToAppError(error);
    expect(appError.status).toBe(502);
    expect(appError.code).toBe(ErrorCode.PROVIDER_ERROR);
    expect(JSON.stringify(appError)).not.toContain('correct-secret');
    expect(JSON.stringify(appError)).not.toContain('upstream-auth-secret');
  });

  it('streams content and reasoning separately and sends only the minimal request', async () => {
    mock = await startMockProvider();
    let content = '';
    let reasoning = '';
    await provider().streamChat(
      {
        requestId: 'request-1',
        model: 'mock-model',
        messages: [
          { role: 'system', content: 'Be concise.' },
          { role: 'user', content: 'Hello' },
        ],
        maxOutputTokens: 37,
      },
      {
        onContent: (delta) => {
          content += delta;
        },
        onReasoning: (delta) => {
          reasoning += delta;
        },
      },
    );

    expect(content).toBe('Hello world');
    expect(reasoning).toBe('Mock reasoning from the mock.');
    const request = mock.requests[0];
    expect(request?.body).toMatchObject({
      model: 'mock-model',
      stream: true,
      max_tokens: 37,
      messages: [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: 'Hello' },
      ],
    });
    expect(JSON.stringify(request?.body)).not.toContain('reasoning_content');
  });

  it('rejects malformed streaming payloads as PROVIDER_ERROR', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.write('data: {not-json}\n\n');
        response.end();
      },
    });
    const promise = provider().streamChat(
      {
        requestId: 'bad-json',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      { onContent: () => undefined, onReasoning: () => undefined },
    );

    await expect(promise).rejects.toMatchObject({ code: ErrorCode.PROVIDER_ERROR });
  });

  it('rejects an invalid success content type without exposing the upstream body', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ secret: 'raw-upstream-body' }));
      },
    });
    const promise = provider().streamChat(
      {
        requestId: 'bad-content-type',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      { onContent: () => undefined, onReasoning: () => undefined },
    );

    const error = await promise.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
      message: 'The model provider returned an error',
    });
    expect((error as Error).message).not.toContain('raw-upstream-body');
  });

  it('maps an upstream HTTP failure to a safe provider error', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'sensitive-upstream-failure' }));
      },
    });
    const promise = provider().streamChat(
      {
        requestId: 'http-failure',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      { onContent: () => undefined, onReasoning: () => undefined },
    );

    await expect(promise).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
      message: 'The model provider returned an error',
    });
  });

  it('times out a stalled upstream stream as PROVIDER_TIMEOUT', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.write(`data: ${JSON.stringify(chatChunk({ content: 'partial' }))}\n\n`);
        // Deliberately leave the response open until the provider deadline.
      },
    });
    const promise = provider({ timeoutMs: 30 }).streamChat(
      {
        requestId: 'timeout',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      { onContent: () => undefined, onReasoning: () => undefined },
    );

    await expect(promise).rejects.toMatchObject({ code: ErrorCode.PROVIDER_TIMEOUT });
  });

  it('aborts only the requested upstream stream on cancel', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.write(`data: ${JSON.stringify(chatChunk({ content: 'partial' }))}\n\n`);
      },
    });
    const client = provider();
    const promise = client.streamChat(
      {
        requestId: 'cancel-me',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      { onContent: () => undefined, onReasoning: () => undefined },
    );
    await mock.waitForRequests(1);
    await client.cancel('cancel-me');

    await expect(promise).rejects.toMatchObject({ code: ErrorCode.PROVIDER_UNAVAILABLE });
    await client.cancel('already-finished');
  });

  it('rejects malformed model discovery responses', async () => {
    mock = await startMockProvider({
      onModels: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: 42 }] }));
      },
    });

    await expect(provider().listModels()).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
  });

  it('accepts usage/timings metadata before the terminal chunk without treating it as content', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        // Metadata-only chunk (no choices) arrives BEFORE any content/finish:
        // this exercises the metadata branch of the chunk parser.
        writeProviderData(response, { choices: [], usage: { total_tokens: 1 } });
        writeProviderData(response, { usage: { total_tokens: 1 }, timings: { predicted_ms: 1 } });
        writeProviderData(response, chatChunk({ content: 'ok' }));
        writeProviderData(response, chatChunk({}, 'stop'));
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    let content = '';
    let reasoning = '';
    await provider().streamChat(
      {
        requestId: 'usage-before-terminal',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      {
        onContent: (delta) => {
          content += delta;
        },
        onReasoning: (delta) => {
          reasoning += delta;
        },
      },
    );
    expect(content).toBe('ok');
    expect(reasoning).toBe('');
  });

  it('completes cleanly on [DONE] after metadata without any finish_reason', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'ok' }));
        writeProviderData(response, { choices: [], usage: { total_tokens: 1 } });
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    let content = '';
    await provider().streamChat(
      {
        requestId: 'done-without-finish',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      {
        onContent: (delta) => {
          content += delta;
        },
        onReasoning: () => undefined,
      },
    );
    expect(content).toBe('ok');
  });

  it('ignores metadata and late chunks that arrive after the terminal chunk', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'ok' }, 'stop'));
        // Everything after the terminal chunk is never read.
        writeProviderData(response, { choices: [], usage: { total_tokens: 99 } });
        writeProviderData(response, chatChunk({ content: ' LATE' }));
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    let content = '';
    await provider().streamChat(
      {
        requestId: 'post-terminal-metadata',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      {
        onContent: (delta) => {
          content += delta;
        },
        onReasoning: () => undefined,
      },
    );
    expect(content).toBe('ok');
  });

  it('maps a timeout while reading the /v1/models body to PROVIDER_TIMEOUT', async () => {
    mock = await startMockProvider({
      onModels: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        // Headers plus a partial body, then the response is held open so the
        // deadline fires during body consumption, not during the initial fetch.
        response.write('{"data":[{"id":"mock-model"}]');
      },
    });
    await expect(provider({ timeoutMs: 100 }).listModels()).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_TIMEOUT,
    });
  });

  it('suppresses chunks that arrive after the terminal finish_reason chunk', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'first' }));
        writeProviderData(response, chatChunk({ content: ' second' }, 'stop'));
        // Late chunks after the terminal chunk must never alter content.
        writeProviderData(response, chatChunk({ content: ' LATE' }));
        writeProviderData(response, chatChunk({ reasoning_content: ' LATE-REASONING' }));
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    let content = '';
    let reasoning = '';
    await provider().streamChat(
      {
        requestId: 'late-chunks',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      {
        onContent: (delta) => {
          content += delta;
        },
        onReasoning: (delta) => {
          reasoning += delta;
        },
      },
    );
    expect(content).toBe('first second');
    expect(reasoning).toBe('');
  });

  it('resolves a clean finish even when the upstream holds the stream open', async () => {
    const upstreamClosed = deferred();
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.on('close', () => upstreamClosed.resolve());
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'done' }, 'stop'));
        // Deliberately never send [DONE] and never end the response.
      },
    });
    let content = '';
    // A regression to waiting for [DONE]/EOF would hit the 500 ms provider
    // deadline and reject with PROVIDER_TIMEOUT instead of resolving.
    await provider({ timeoutMs: 500 }).streamChat(
      {
        requestId: 'held-open-after-finish',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      {
        onContent: (delta) => {
          content += delta;
        },
        onReasoning: () => undefined,
      },
    );
    expect(content).toBe('done');
    await withDeadline(upstreamClosed.promise, 2_000, 'upstream close after clean finish');
  });

  it('cancels the upstream reader on malformed chunks while preserving the error category', async () => {
    const upstreamClosed = deferred();
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.on('close', () => upstreamClosed.resolve());
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.write('data: {not-json}\n\n');
        // Deliberately hold the response open; only client-side cleanup can
        // close it.
      },
    });
    const promise = provider({ timeoutMs: 5_000 }).streamChat(
      {
        requestId: 'malformed-held-open',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      { onContent: () => undefined, onReasoning: () => undefined },
    );

    await expect(promise).rejects.toMatchObject({ code: ErrorCode.PROVIDER_ERROR });
    await withDeadline(upstreamClosed.promise, 2_000, 'upstream close after malformed chunk');
  });

  it('cancels the upstream reader when a chunk exceeds the size cap', async () => {
    const upstreamClosed = deferred();
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.on('close', () => upstreamClosed.resolve());
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.write(`data: ${'x'.repeat(1_100_000)}\n\n`);
        // Deliberately hold the response open.
      },
    });
    const promise = provider({ timeoutMs: 5_000 }).streamChat(
      {
        requestId: 'oversized-chunk',
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 10,
      },
      { onContent: () => undefined, onReasoning: () => undefined },
    );

    await expect(promise).rejects.toMatchObject({ code: ErrorCode.PROVIDER_ERROR });
    await withDeadline(upstreamClosed.promise, 2_000, 'upstream close after size-cap exit');
  });

  it('rejects an oversized /v1/models body without reading it without bound', async () => {
    mock = await startMockProvider({
      onModels: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write('{"data":[{"id":"mock-model","padding":"');
        response.write('x'.repeat(1_100_000));
        response.end('"}]}');
      },
    });

    await expect(provider().listModels()).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
  });

  it('rejects an endless /v1/models body once the bound is exceeded', async () => {
    mock = await startMockProvider({
      onModels: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write('{"data":[');
        const pump = setInterval(() => {
          if (response.writableEnded || response.destroyed) {
            clearInterval(pump);
            return;
          }
          response.write('x'.repeat(64_000));
        }, 5);
        response.on('close', () => clearInterval(pump));
      },
    });

    await expect(provider({ timeoutMs: 5_000 }).listModels()).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
  });

  /**
   * Builds a provider whose upstream answers with the given chunks (one read
   * per chunk) and then either closes (EOF) or holds the stream open.
   * `onCancel` fires only if the client cancels the upstream reader.
   */
  function chunkedProvider(
    chunks: readonly Uint8Array[],
    onCancel: () => void,
    options: { close?: boolean } = {},
  ): LlamaCppProvider {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (options.close === true) controller.close();
        // Otherwise held open: only client-side cancellation can close it.
      },
      cancel: onCancel,
    });
    const fetchImpl = (() =>
      Promise.resolve(
        new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      )) as typeof fetch;
    return new LlamaCppProvider({
      baseUrl: 'http://127.0.0.1:9',
      timeoutMs: 5_000,
      maxOutputTokens: 10,
      fetchImpl,
    });
  }

  function singleReadProvider(chunk: Uint8Array, onCancel: () => void): LlamaCppProvider {
    return chunkedProvider([chunk], onCancel);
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

  function streamRequest(requestId: string) {
    return {
      request: {
        requestId,
        model: 'mock-model',
        messages: [{ role: 'user' as const, content: 'Hello' }],
        maxOutputTokens: 10,
      },
      callbacks: { onContent: () => undefined, onReasoning: () => undefined },
    };
  }

  it('honors a terminal event coalesced with oversized late lines in a single read', async () => {
    // One read holds a valid terminal chunk followed by >1MB of late lines.
    // The terminal event must be honored and every later byte ignored,
    // instead of the whole read being rejected by the buffer bound first.
    let upstreamCancelled = false;
    const terminal = `data: ${JSON.stringify(chatChunk({ content: 'final', reasoning_content: 'think' }, 'stop'))}\n\n`;
    const lateLine = `data: ${JSON.stringify(chatChunk({ content: 'LATE' }, 'length'))}\n\n`;
    const giant = new TextEncoder().encode(
      terminal + lateLine.repeat(Math.ceil(1_100_000 / lateLine.length)),
    );
    const injected = singleReadProvider(giant, () => {
      upstreamCancelled = true;
    });
    let content = '';
    let reasoning = '';
    const { request } = streamRequest('coalesced-terminal');
    await injected.streamChat(request, {
      onContent: (delta) => {
        content += delta;
      },
      onReasoning: (delta) => {
        reasoning += delta;
      },
    });

    expect(content).toBe('final');
    expect(reasoning).toBe('think');
    expect(upstreamCancelled).toBe(true);
  });

  it('still rejects an oversized unparsed leftover with no earlier terminal event', async () => {
    // One read of >1MB with no newline: nothing is parsed, so the leftover
    // bound must still fail safely and close the upstream.
    let upstreamCancelled = false;
    const giant = new TextEncoder().encode(`data: ${'x'.repeat(1_100_000)}`);
    const injected = singleReadProvider(giant, () => {
      upstreamCancelled = true;
    });
    const { request, callbacks } = streamRequest('oversized-leftover');

    await expect(injected.streamChat(request, callbacks)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
    expect(upstreamCancelled).toBe(true);
  });

  it('still rejects an oversized complete event with no earlier terminal event', async () => {
    // One read holding a single >1MB data event (newline-terminated) and no
    // terminal: the per-event bound must still fail safely.
    let upstreamCancelled = false;
    const giant = new TextEncoder().encode(`data: ${'x'.repeat(1_100_000)}\n\n`);
    const injected = singleReadProvider(giant, () => {
      upstreamCancelled = true;
    });
    const { request, callbacks } = streamRequest('oversized-event');

    await expect(injected.streamChat(request, callbacks)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
    expect(upstreamCancelled).toBe(true);
  });

  it('rejects an oversized comment line even when a valid terminal follows in the same read', async () => {
    // Every complete line counts toward the bound before it is discarded: an
    // oversized comment cannot bypass the cap, and the later valid terminal
    // cannot retroactively make the stream clean.
    let upstreamCancelled = false;
    const comment = `:${'x'.repeat(1_100_000)}\n\n`;
    const terminal = `data: ${JSON.stringify(chatChunk({ content: 'final' }, 'stop'))}\n\n`;
    const giant = new TextEncoder().encode(comment + terminal);
    const injected = singleReadProvider(giant, () => {
      upstreamCancelled = true;
    });
    const { request, callbacks } = streamRequest('oversized-comment');

    await expect(injected.streamChat(request, callbacks)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
    expect(upstreamCancelled).toBe(true);
  });

  it('rejects an oversized non-data field even when a valid terminal follows in the same read', async () => {
    let upstreamCancelled = false;
    const field = `event: ${'x'.repeat(1_100_000)}\n\n`;
    const terminal = `data: ${JSON.stringify(chatChunk({ content: 'final' }, 'stop'))}\n\n`;
    const giant = new TextEncoder().encode(field + terminal);
    const injected = singleReadProvider(giant, () => {
      upstreamCancelled = true;
    });
    const { request, callbacks } = streamRequest('oversized-field');

    await expect(injected.streamChat(request, callbacks)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
    expect(upstreamCancelled).toBe(true);
  });

  it('enforces the cap in UTF-8 wire bytes for multibyte complete lines and data payloads', async () => {
    // 400k € characters are 400k UTF-16 code units but ~1.2MB of wire bytes:
    // under UTF-16 accounting this line would pass the 1MB cap.
    let upstreamCancelled = false;
    const line = `data: ${JSON.stringify(chatChunk({ content: '€'.repeat(400_000) }))}\n\n`;
    const terminal = `data: ${JSON.stringify(chatChunk({}, 'stop'))}\n\n`;
    const giant = new TextEncoder().encode(line + terminal);
    const injected = singleReadProvider(giant, () => {
      upstreamCancelled = true;
    });
    const { request, callbacks } = streamRequest('multibyte-line');

    await expect(injected.streamChat(request, callbacks)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
    expect(upstreamCancelled).toBe(true);
  });

  it('enforces the leftover cap in UTF-8 wire bytes for multibyte content', async () => {
    // 400k € with no newline: ~1.2MB of wire bytes left unparsed (400k units
    // under UTF-16 accounting, which would not trip the cap).
    let upstreamCancelled = false;
    const giant = new TextEncoder().encode(`data: ${'€'.repeat(400_000)}`);
    const injected = singleReadProvider(giant, () => {
      upstreamCancelled = true;
    });
    const { request, callbacks } = streamRequest('multibyte-leftover');

    await expect(injected.streamChat(request, callbacks)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
    expect(upstreamCancelled).toBe(true);
  });

  it('honors the cumulative data-event cap at the exact CRLF wire-byte boundary across reads', async () => {
    // 499,000 empty CRLF data lines (2 wire bytes of data payload each) plus a
    // terminal data line padded so the cumulative data payload lands on
    // exactly 1,000,000 wire bytes: the cap (strictly greater) must not trip
    // and the terminal must be honored. Each read stays far under the
    // per-batch complete-line cap, isolating the cumulative data-event cap.
    const CAP = 1_000_000;
    const emptyLines = 499_000;
    const terminalJson = terminalJsonOfLength(CAP - emptyLines * 2 - 2);
    const chunks = [
      ...emptyCrlfDataLineChunks(emptyLines),
      new TextEncoder().encode(`data: ${terminalJson}\r\n\r\n`),
    ];
    let upstreamCancelled = false;
    const injected = chunkedProvider(chunks, () => {
      upstreamCancelled = true;
    });
    const { request } = streamRequest('crlf-data-boundary');
    let content = '';
    await injected.streamChat(request, {
      onContent: (delta) => {
        content += delta;
      },
      onReasoning: () => undefined,
    });

    expect(content.length).toBeGreaterThan(0);
    expect(upstreamCancelled).toBe(true);
  }, 30_000);

  it('trips the cumulative data-event cap one empty CRLF line past the wire-byte boundary', async () => {
    // One more empty CRLF data line than the boundary run: the cumulative data
    // payload reaches 1,000,002 wire bytes at the terminal line and must trip.
    const CAP = 1_000_000;
    const emptyLines = 499_001;
    const terminalJson = terminalJsonOfLength(CAP - 499_000 * 2 - 2);
    const chunks = [
      ...emptyCrlfDataLineChunks(emptyLines),
      new TextEncoder().encode(`data: ${terminalJson}\r\n\r\n`),
    ];
    let upstreamCancelled = false;
    const injected = chunkedProvider(chunks, () => {
      upstreamCancelled = true;
    });
    const { request, callbacks } = streamRequest('crlf-data-just-over');

    await expect(injected.streamChat(request, callbacks)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
    expect(upstreamCancelled).toBe(true);
  }, 30_000);

  it('accounts CRLF comment lines at the exact complete-line wire-byte boundary', async () => {
    const CAP = 1_000_000;
    const encoder = new TextEncoder();
    const terminal = `data: ${JSON.stringify(chatChunk({ content: 'hi' }, 'stop'))}\n\n`;

    // Boundary: comment content of CAP-2 bytes + CRLF = exactly CAP wire bytes
    // in its own read: not over the cap, and the later terminal is honored.
    let cancelledBoundary = false;
    const boundary = chunkedProvider(
      [encoder.encode(`:${'x'.repeat(CAP - 3)}\r\n`), encoder.encode(terminal)],
      () => {
        cancelledBoundary = true;
      },
    );
    const { request } = streamRequest('crlf-comment-boundary');
    let content = '';
    await boundary.streamChat(request, {
      onContent: (delta) => {
        content += delta;
      },
      onReasoning: () => undefined,
    });
    expect(content).toBe('hi');
    expect(cancelledBoundary).toBe(true);

    // Just over: one more content byte -> CAP+1 wire bytes -> rejected.
    let cancelledOver = false;
    const over = chunkedProvider(
      [encoder.encode(`:${'x'.repeat(CAP - 2)}\r\n`), encoder.encode(terminal)],
      () => {
        cancelledOver = true;
      },
    );
    const { request: overRequest, callbacks } = streamRequest('crlf-comment-over');
    await expect(over.streamChat(overRequest, callbacks)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
    expect(cancelledOver).toBe(true);
  });

  it('accounts CRLF non-data field lines at the exact complete-line wire-byte boundary', async () => {
    const CAP = 1_000_000;
    const encoder = new TextEncoder();
    const terminal = `data: ${JSON.stringify(chatChunk({ content: 'hi' }, 'stop'))}\n\n`;

    // Boundary: 'event: ' (7 bytes) + CAP-9 content bytes + CRLF = CAP wire bytes.
    let cancelledBoundary = false;
    const boundary = chunkedProvider(
      [encoder.encode(`event: ${'x'.repeat(CAP - 9)}\r\n`), encoder.encode(terminal)],
      () => {
        cancelledBoundary = true;
      },
    );
    const { request } = streamRequest('crlf-field-boundary');
    let content = '';
    await boundary.streamChat(request, {
      onContent: (delta) => {
        content += delta;
      },
      onReasoning: () => undefined,
    });
    expect(content).toBe('hi');
    expect(cancelledBoundary).toBe(true);

    // Just over: CAP+1 wire bytes -> rejected.
    let cancelledOver = false;
    const over = chunkedProvider(
      [encoder.encode(`event: ${'x'.repeat(CAP - 8)}\r\n`), encoder.encode(terminal)],
      () => {
        cancelledOver = true;
      },
    );
    const { request: overRequest, callbacks } = streamRequest('crlf-field-over');
    await expect(over.streamChat(overRequest, callbacks)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
    expect(cancelledOver).toBe(true);
  });

  it('honors a valid terminal line exactly at the cap with no trailing LF at EOF', async () => {
    // The unterminated EOF line's wire bytes are exactly CAP: zero terminator
    // bytes may be added, so the terminal must be honored rather than rejected
    // by a phantom newline byte.
    const CAP = 1_000_000;
    const line = `data: ${terminalJsonOfLength(CAP - 6)}`;
    let upstreamCancelled = false;
    const injected = chunkedProvider(
      [new TextEncoder().encode(line)],
      () => {
        upstreamCancelled = true;
      },
      { close: true },
    );
    const { request } = streamRequest('eof-terminal-boundary');
    let content = '';
    await injected.streamChat(request, {
      onContent: (delta) => {
        content += delta;
      },
      onReasoning: () => undefined,
    });

    expect(content.length).toBeGreaterThan(0);
    // EOF already closed the stream, so no reader cancel is expected.
    expect(upstreamCancelled).toBe(false);
  });

  it('rejects a terminal line one wire byte over the cap at EOF', async () => {
    const CAP = 1_000_000;
    const line = `data: ${terminalJsonOfLength(CAP - 5)}`;
    const injected = chunkedProvider([new TextEncoder().encode(line)], () => undefined, {
      close: true,
    });
    const { request, callbacks } = streamRequest('eof-terminal-over');

    await expect(injected.streamChat(request, callbacks)).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
    });
  });
});
