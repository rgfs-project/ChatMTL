import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { ErrorCode } from '@shared/errors';

import type { ProviderConfigEntry } from './provider-config';
import { ProviderRegistry } from './registry';

interface RunningDiscoveryServer {
  server: Server;
  baseUrl: string;
  close(): Promise<void>;
}

const servers: RunningDiscoveryServer[] = [];
const registries: ProviderRegistry[] = [];

async function startDiscoveryServer(handler: RequestListener): Promise<RunningDiscoveryServer> {
  const server = createServer(handler);
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const running: RunningDiscoveryServer = {
    server,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  servers.push(running);
  return running;
}

function registryFor(baseUrl: string, timeoutMs = 1_000): ProviderRegistry {
  const entry: ProviderConfigEntry = {
    id: 'http',
    name: 'HTTP',
    kind: 'openai-compatible',
    baseUrl,
    timeoutMs,
    capabilities: {},
  };
  const registry = new ProviderRegistry({ entries: [entry] });
  registries.push(registry);
  return registry;
}

afterEach(async () => {
  for (const registry of registries.splice(0)) registry.close();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('real HTTP discovery normalization', () => {
  it('maps a models-body deadline to PROVIDER_TIMEOUT', async () => {
    const running = await startDiscoveryServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write('{"data":');
      // Keep the body open beyond the provider deadline.
    });
    const registry = registryFor(running.baseUrl, 50);
    await expect(registry.validatePair('http', 'model')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_TIMEOUT,
      status: 504,
    });
  });

  it('maps malformed models JSON shape to PROVIDER_ERROR', async () => {
    const running = await startDiscoveryServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: 42 }] }));
    });
    const registry = registryFor(running.baseUrl);
    await expect(registry.validatePair('http', 'model')).rejects.toMatchObject({
      code: ErrorCode.PROVIDER_ERROR,
      status: 502,
    });
  });

  it('maps applicable upstream failures without leaking their bodies', async () => {
    const running = await startDiscoveryServer((_request, response) => {
      response.writeHead(500, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'sensitive-upstream-body' }));
    });
    const registry = registryFor(running.baseUrl);
    const error = await registry.validatePair('http', 'model').catch((value: unknown) => value);
    expect(error).toMatchObject({ code: ErrorCode.PROVIDER_ERROR, status: 502 });
    expect(JSON.stringify(error)).not.toContain('sensitive-upstream-body');
  });
});
