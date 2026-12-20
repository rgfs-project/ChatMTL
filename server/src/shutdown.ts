import type { Logger } from './logger';

/** Minimal structural view of an HTTP server for graceful shutdown. */
export interface ClosableServer {
  close(callback?: () => void): unknown;
}

export interface ShutdownOptions {
  server: ClosableServer;
  logger: Logger;
  exit?: (code: number) => void;
  forceExitMs?: number;
}

/**
 * Creates the graceful-shutdown handler: on signal, stop accepting
 * connections, close the server, and exit 0 once it drains. If closing
 * hangs, exit 1 after forceExitMs. Repeated signals are ignored.
 *
 * Kept separate from the entry point so the behavior is unit-testable on
 * every platform (Windows cannot deliver POSIX signals to child processes,
 * so the real-signal path is exercised by scripts/verify.mjs on POSIX/CI).
 */
export function createShutdownHandler(options: ShutdownOptions): (signal: string) => void {
  const { server, logger } = options;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const forceExitMs = options.forceExitMs ?? 5000;
  let shuttingDown = false;

  return (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info('shutting down', { signal });
    const forceExit = setTimeout(() => exit(1), forceExitMs);
    forceExit.unref();
    server.close(() => exit(0));
  };
}
