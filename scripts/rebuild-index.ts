import { ConversationIndex } from '../server/src/conversations/conversation-index';
import { loadConfig, loadDotEnvFile, resolveLocalUserId } from '../server/src/config';
import { createLogger } from '../server/src/logger';
import { ConversationStorage } from '../server/src/storage/conversation-storage';

/** Internal Phase 3 maintenance entry point; no admin route is introduced. */
async function main(): Promise<void> {
  loadDotEnvFile();
  const config = loadConfig();
  const logger = createLogger({ level: config.LOG_LEVEL });
  const storage = new ConversationStorage({
    dataDir: config.DATA_DIR,
    localUserId: resolveLocalUserId(config),
    logger,
  });
  const index = new ConversationIndex(storage, { logger });
  storage.setIndexInvalidator((id, change) => index.invalidate(id, change));
  const entries = await index.rebuild();
  process.stdout.write(`${JSON.stringify({ rebuilt: entries.length })}\n`);
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Index rebuild failed: ${message}\n`);
  process.exitCode = 1;
});
