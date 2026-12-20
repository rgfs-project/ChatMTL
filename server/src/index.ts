import { createApp } from './app';
import { type AppConfig, loadConfig, loadDotEnvFile } from './config';
import { createLogger } from './logger';
import { createShutdownHandler } from './shutdown';

/**
 * Server entry point. Configuration is validated once here at boot; any
 * problem prints a clear message to stderr and exits non-zero (fail fast).
 */
function main(): void {
  let config: AppConfig;
  try {
    loadDotEnvFile();
    config = loadConfig();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`ChatDS failed to start: ${message}\n`);
    process.exit(1);
  }

  const logger = createLogger({ level: config.LOG_LEVEL });
  const app = createApp(logger);

  // Loopback only: ChatDS is a local-first, single-process application.
  const server = app.listen(config.PORT, '127.0.0.1', () => {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : config.PORT;
    logger.info('listening', { port, dataDir: config.DATA_DIR, nodeEnv: config.NODE_ENV });
  });

  server.on('error', (error: Error) => {
    logger.error('server error', { err: error });
    process.exit(1);
  });

  const shutdown = createShutdownHandler({ server, logger });
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
