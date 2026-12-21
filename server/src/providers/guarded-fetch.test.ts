import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ErrorCode } from '@shared/errors';

import { createGuardedFetch } from './guarded-fetch';
import { createSsrfPolicy } from './ssrf';

interface RunningServer {
  server: Server;
  port: number;
  hits: number;
  close(): Promise<void>;
}

const running: RunningServer[] = [];

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<RunningServer> {
  const server = createServer(handler);
  const sockets = new Set<Socket>();
  let hits = 0;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('request', () => {
    hits += 1;
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const runningServer: RunningServer = {
    server,
    port: (server.address() as AddressInfo).port,
    get hits() {
      return hits;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  };
  running.push(runningServer);
  return runningServer;
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
});

describe('guarded provider transport (INV-19)', () => {
  it('normalizes a malformed direct URL to ENDPOINT_NOT_ALLOWED', async () => {
    const guardedFetch = createGuardedFetch();
    await expect(guardedFetch('not a valid URL')).rejects.toMatchObject({
      code: ErrorCode.ENDPOINT_NOT_ALLOWED,
    });
  });

  it('pins a real request to the checked address without a second rebinding resolution', async () => {
    const target = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: 'pinned-model' }] }));
    });
    const resolver = vi.fn(async () => {
      if (resolver.mock.calls.length > 1) return [{ address: '127.0.0.2', family: 4 as const }];
      return [{ address: '127.0.0.1', family: 4 as const }];
    });
    const guardedFetch = createGuardedFetch({ resolveDns: resolver });
    const response = await guardedFetch(`http://provider.test:${target.port}/v1/models`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: [{ id: 'pinned-model' }] });
    expect(resolver).toHaveBeenCalledOnce();
    expect(target.hits).toBe(1);
  });

  it('checks every resolved address before any socket is opened', async () => {
    const target = await startServer((_request, response) => response.end('unexpected'));
    const guardedFetch = createGuardedFetch({
      resolveDns: async () => [
        { address: '127.0.0.1', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
    });
    await expect(
      guardedFetch(`http://provider.test:${target.port}/v1/models`),
    ).rejects.toMatchObject({ code: ErrorCode.ENDPOINT_NOT_ALLOWED });
    expect(target.hits).toBe(0);
  });

  it('refuses a real redirect and never requests its Location target', async () => {
    const destination = await startServer((_request, response) => response.end('destination'));
    const redirect = await startServer((_request, response) => {
      response.writeHead(302, {
        Location: `http://127.0.0.1:${destination.port}/v1/models`,
      });
      response.end();
    });
    const guardedFetch = createGuardedFetch();
    await expect(guardedFetch(`http://127.0.0.1:${redirect.port}/v1/models`)).rejects.toMatchObject(
      { code: ErrorCode.PROVIDER_ERROR },
    );
    expect(redirect.hits).toBe(1);
    expect(destination.hits).toBe(0);
  });

  it('blocks a real loopback request when private providers are disabled', async () => {
    const target = await startServer((_request, response) => response.end('unexpected'));
    const guardedFetch = createGuardedFetch({
      policy: createSsrfPolicy({ allowPrivate: false }),
    });
    await expect(guardedFetch(`http://127.0.0.1:${target.port}/v1/models`)).rejects.toMatchObject({
      code: ErrorCode.ENDPOINT_NOT_ALLOWED,
    });
    expect(target.hits).toBe(0);
  });

  it('keeps abort signals active through streaming body consumption', async () => {
    const target = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"choices":[]}\n\n');
      // Deliberately leave the body open until the test aborts it.
    });
    const controller = new AbortController();
    const guardedFetch = createGuardedFetch();
    const response = await guardedFetch(`http://127.0.0.1:${target.port}/stream`, {
      signal: controller.signal,
    });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    expect(await reader?.read()).toMatchObject({ done: false });
    const pending = reader?.read();
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(target.hits).toBe(1);
  });
});
