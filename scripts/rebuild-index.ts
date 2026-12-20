import { MultiUserConversationService } from '../server/src/conversations/multiuser-conversation-service';
import { UserRegistry } from '../server/src/auth/user-registry';
import { loadConfig, loadDotEnvFile } from '../server/src/config';
import { createLogger } from '../server/src/logger';
import { DataPaths } from '../server/src/storage/paths';

/** Rebuild every canonical account's derived index; no identity argv is accepted. */
async function main(): Promise<void> {
  loadDotEnvFile();
  const config = loadConfig();
  const logger = createLogger({ level: config.LOG_LEVEL });
  const paths = new DataPaths(config.DATA_DIR);
  const users = new UserRegistry({ paths, logger });
  const conversations = new MultiUserConversationService({ paths, users, logger });
  await users.initialize();
  let rebuilt = 0;
  for (const user of await users.listPublicUsers()) {
    rebuilt += (await conversations.rebuildIndex(user.id)).length;
  }
  process.stdout.write(`${JSON.stringify({ rebuilt })}\n`);
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Index rebuild failed: ${message}\n`);
  process.exitCode = 1;
});
