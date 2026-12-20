import { afterEach, describe, expect, it } from 'vitest';

import type { ProviderSettings } from '../server/src/config';
import {
  chatChunk,
  startMockProvider,
  writeProviderData,
  type RunningMockProvider,
} from '../server/src/testing/mock-provider';
import {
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

  it('derives finish status from actual observations, not absence guesses', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        // Chunks with content but no finish_reason and no [DONE].
        writeProviderData(response, chatChunk({ content: 'hi' }));
        response.end();
      },
    });
    const result = await probeStream(settings(mock.baseUrl), 'mock-model');

    expect(result.facts.sawChunk).toBe(true);
    expect(result.chunkShape.status).toBe('verified');
    expect(result.finish.status).toBe('UNVERIFIED');
    expect(result.finish.detail).toContain('no finish_reason');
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

  it('sanitizeNoteField strips control characters, bounds length, and escapes Markdown', () => {
    const sanitized = sanitizeNoteField('a\nb\rc\td|*_[`]', 120);
    expect(sanitized).not.toContain('\n');
    expect(sanitized).not.toContain('\r');
    expect(sanitized).not.toContain('\t');
    expect(sanitized).toContain('\\|');
    expect(sanitized).toContain('\\*');
    expect(sanitizeNoteField('x'.repeat(500), 10).length).toBeLessThanOrEqual(12);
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
});
