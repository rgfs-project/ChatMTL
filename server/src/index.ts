import { createCompositionRoot } from './composition';
import { type AppConfig, loadConfig, loadDotEnvFile } from './config';
import { createLogger } from './logger';
import { createShutdownHandler } from './shutdown';

/** Boot fails before listening if configuration or startup recovery fails. */
async function main(): Promise<void> {
  let config: AppConfig;
  try {
    loadDotEnvFile();
    config = loadConfig();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`ChatDS failed to start: ${message}\n`);
    process.exitCode = 1;
    return;
  }

  const logger = createLogger({ level: config.LOG_LEVEL });
  const { app, manager, ready } = createCompositionRoot(config, logger);
  try {
    await ready;
  } catch (error) {
    if ('closeAsync' in manager) await manager.closeAsync();
    else manager.close();
    logger.error('startup recovery failed', { err: error });
    process.stderr.write('ChatDS failed to start: storage recovery failed\n');
    process.exitCode = 1;
    return;
  }

  // Loopback only: ChatDS is a local-first, single-process application.
  const server = app.listen(config.PORT, '127.0.0.1', () => {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : config.PORT;
    logger.info('listening', { port, dataDir: config.DATA_DIR, nodeEnv: config.NODE_ENV });
  });

  server.on('error', (error: Error) => {
    logger.error('server error', { err: error });
    process.exitCode = 1;
  });

  const shutdown = createShutdownHandler({ server, logger });
  const handleSignal = (signal: string) => {
    // Closing observation streams is not cancellation; explicit manager close
    // is only for process shutdown, never for an SSE disconnect.
    manager.close();
    shutdown(signal);
  };
  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`ChatDS failed to start: ${message}\n`);
  process.exitCode = 1;
});
