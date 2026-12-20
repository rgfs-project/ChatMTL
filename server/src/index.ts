import { createApp } from './app';
import {
  PROVIDER_DEFAULTS,
  type AppConfig,
  loadConfig,
  loadDotEnvFile,
  resolveGenerationSettings,
  resolveProviderSettings,
} from './config';
import { GenerationManager } from './generations/generation-manager';
import { createLogger } from './logger';
import { LlamaCppProvider } from './providers/llama-cpp';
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
  const providerSettings = resolveProviderSettings(config);
  const generationSettings = resolveGenerationSettings(config);
  const provider = providerSettings === null ? null : new LlamaCppProvider(providerSettings);
  const manager = new GenerationManager({
    provider,
    logger,
    timeoutMs: providerSettings?.timeoutMs ?? PROVIDER_DEFAULTS.timeoutMs,
    maxOutputTokens: providerSettings?.maxOutputTokens ?? PROVIDER_DEFAULTS.maxOutputTokens,
    defaultContextTokens:
      providerSettings?.defaultContextTokens ?? PROVIDER_DEFAULTS.defaultContextTokens,
    retentionMs: generationSettings.retentionMs,
    cap: generationSettings.cap,
  });
  const app = createApp(logger, {
    generationManager: manager,
    heartbeatMs: generationSettings.heartbeatMs,
  });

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
  const handleSignal = (signal: string) => {
    // Closing observation streams is not cancellation; explicit manager close
    // is only for process shutdown, never for an SSE disconnect.
    manager.close();
    shutdown(signal);
  };
  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
}

main();
