import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Socket } from 'node:net';

export interface MockProviderRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: unknown;
  rawBody: string;
}

export type MockStreamHandler = (
  request: MockProviderRequest,
  response: ServerResponse,
) => void | Promise<void>;

export interface MockProviderOptions {
  apiKey?: string;
  models?: readonly string[];
  onStream?: MockStreamHandler;
  onModels?: (request: MockProviderRequest, response: ServerResponse) => void;
  /** Optional handler for any other path (e.g. /props, /tokenize); defaults to a 404 JSON response. */
  onOther?: MockStreamHandler;
}

export interface RunningMockProvider {
  baseUrl: string;
  requests: MockProviderRequest[];
  waitForRequests(count?: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export function chatChunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): Record<string, unknown> {
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'mock-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

export function writeProviderData(response: ServerResponse, data: unknown): void {
  const serialized = typeof data === 'string' ? data : JSON.stringify(data);
  response.write(`data: ${serialized}\n\n`);
}

async function readRequest(request: IncomingMessage): Promise<MockProviderRequest> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
    size += bytes.byteLength;
    if (size > 2_000_000) throw new Error('Mock request body too large');
    chunks.push(bytes);
  }
  const rawBody = new TextDecoder().decode(concatBytes(chunks));
  let body: unknown = null;
  if (rawBody.length > 0) {
    body = JSON.parse(rawBody) as unknown;
  }
  return {
    method: request.method ?? '',
    url: request.url ?? '',
    headers: request.headers,
    body,
    rawBody,
  };
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function defaultStream(
  _request: MockProviderRequest,
  response: ServerResponse,
): Promise<void> {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  writeProviderData(
    response,
    chatChunk({ role: 'assistant', reasoning_content: 'Mock reasoning ' }),
  );
  await Promise.resolve();
  writeProviderData(response, chatChunk({ content: 'Hello' }));
  await Promise.resolve();
  writeProviderData(
    response,
    chatChunk({ reasoning_content: 'from the mock.', content: ' world' }),
  );
  await Promise.resolve();
  writeProviderData(response, chatChunk({}, 'stop'));
  writeProviderData(response, {
    choices: [],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    timings: { predicted_ms: 1 },
  });
  writeProviderData(response, '[DONE]');
  response.end();
}

/**
 * Deterministic in-process OpenAI-compatible HTTP fixture. It is a test double,
 * not evidence about a live llama.cpp server; provider-notes.md keeps that
 * distinction explicit.
 */
export async function startMockProvider(
  options: MockProviderOptions = {},
): Promise<RunningMockProvider> {
  const requests: MockProviderRequest[] = [];
  const sockets = new Set<Socket>();
  const waiters = new Set<() => void>();
  const models = options.models ?? ['mock-model', 'mock-other'];
  const onStream = options.onStream ?? defaultStream;

  const server: Server = createServer((incoming, response) => {
    response.on('error', () => undefined);
    void (async () => {
      const request = await readRequest(incoming);
      requests.push(request);
      for (const notify of [...waiters]) notify();

      if (
        options.apiKey !== undefined &&
        incoming.headers.authorization !== `Bearer ${options.apiKey}`
      ) {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'upstream-auth-secret' } }));
        return;
      }

      if (incoming.method === 'GET' && incoming.url === '/v1/models') {
        if (options.onModels !== undefined) {
          options.onModels(request, response);
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            object: 'list',
            data: models.map((id) => ({
              id,
              object: 'model',
              created: 0,
              owned_by: 'mock-upstream-owner',
              context_length: 8_192,
            })),
          }),
        );
        return;
      }

      if (incoming.method === 'POST' && incoming.url === '/v1/chat/completions') {
        await onStream(request, response);
        return;
      }

      if (options.onOther !== undefined) {
        await options.onOther(request, response);
        return;
      }

      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'mock-upstream-not-found' } }));
    })().catch(() => {
      if (!response.headersSent) {
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'mock-upstream-failure' } }));
      } else if (!response.writableEnded) {
        response.end();
      }
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    async waitForRequests(count = 1, timeoutMs = 5_000) {
      if (requests.length >= count) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(notify);
          reject(
            new Error(`Mock provider received ${requests.length} requests, expected ${count}`),
          );
        }, timeoutMs);
        const notify = () => {
          if (requests.length < count) return;
          clearTimeout(timer);
          waiters.delete(notify);
          resolve();
        };
        waiters.add(notify);
        notify();
      });
    },
    async close() {
      for (const notify of [...waiters]) notify();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of [...sockets]) socket.destroy();
      });
    },
  };
}
