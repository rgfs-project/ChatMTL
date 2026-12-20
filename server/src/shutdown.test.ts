import { describe, expect, it } from 'vitest';

import { createNullLogger } from './logger';
import { createShutdownHandler } from './shutdown';

function fakeServer(closeBehavior: 'callback' | 'hang') {
  const calls: string[] = [];
  const server = {
    close(callback?: () => void) {
      calls.push('close');
      if (closeBehavior === 'callback') {
        callback?.();
      }
      return server;
    },
  };
  return { server, calls };
}

describe('createShutdownHandler', () => {
  it('closes the server and exits 0 on signal', () => {
    const { server, calls } = fakeServer('callback');
    const exitCodes: number[] = [];
    const shutdown = createShutdownHandler({
      server,
      logger: createNullLogger(),
      exit: (code) => exitCodes.push(code),
    });

    shutdown('SIGTERM');

    expect(calls).toEqual(['close']);
    expect(exitCodes).toEqual([0]);
  });

  it('ignores repeated signals while shutting down', () => {
    const { server, calls } = fakeServer('callback');
    const exitCodes: number[] = [];
    const shutdown = createShutdownHandler({
      server,
      logger: createNullLogger(),
      exit: (code) => exitCodes.push(code),
    });

    shutdown('SIGTERM');
    shutdown('SIGINT');

    expect(calls).toEqual(['close']);
    expect(exitCodes).toEqual([0]);
  });

  it('exits 1 when closing hangs past the force-exit timeout', async () => {
    const { server } = fakeServer('hang');
    const exitCodes: number[] = [];
    const shutdown = createShutdownHandler({
      server,
      logger: createNullLogger(),
      exit: (code) => exitCodes.push(code),
      forceExitMs: 20,
    });

    shutdown('SIGTERM');
    expect(exitCodes).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(exitCodes).toEqual([1]);
  });
});
