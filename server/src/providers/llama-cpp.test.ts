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

  it('accepts final usage/timings metadata without treating it as content', async () => {
    mock = await startMockProvider({
      onStream: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeProviderData(response, chatChunk({ content: 'ok' }, 'stop'));
        writeProviderData(response, { choices: [], usage: { total_tokens: 1 } });
        writeProviderData(response, '[DONE]');
        response.end();
      },
    });
    let content = '';
    await provider().streamChat(
      {
        requestId: 'usage',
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
});
