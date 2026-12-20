import express, { type Express } from 'express';

import { ConversationIndex } from './conversations/conversation-index';
import { GenerationManager, type GenerationManagerOptions } from './generations/generation-manager';
import {
  PersistentGenerationManager,
  type GenerationRouteManager,
} from './generations/persistent-generation-manager';
import type { Logger } from './logger';
import { createErrorHandler } from './middleware/error-handler';
import { notFoundHandler } from './middleware/not-found';
import type { Provider } from './providers/types';
import { createConversationRouter } from './routes/conversations';
import { createGenerationRouter } from './routes/generations';
import type { ConversationStorage } from './storage/conversation-storage';
import { createHealthRouter } from './routes/health';
import { rejectUnparsedBody } from './validation';

/** JSON body size limit for all routes (Phase 1 decision: 100kb). */
export const JSON_BODY_LIMIT = '100kb';

export interface AppOptions {
  provider?: Provider | null;
  generationManager?: GenerationRouteManager;
  generationOptions?: Omit<GenerationManagerOptions, 'provider' | 'logger'>;
  heartbeatMs?: number;
  conversationStorage?: ConversationStorage;
  conversationIndex?: ConversationIndex;
}

/**
 * Builds the Express application. Middleware order matters:
 * body parsing -> routes -> canonical 404 -> canonical error handler.
 * Express 5 forwards rejected async handler promises to the error handler
 * natively; no wrapper libraries are used.
 */
export function createApp(logger: Logger, options: AppOptions = {}): Express {
  const app = express();
  const manager: GenerationRouteManager =
    options.generationManager ??
    new GenerationManager({
      provider: options.provider ?? null,
      ...options.generationOptions,
      logger,
    });
  const conversationIndex = options.conversationStorage
    ? (options.conversationIndex ?? new ConversationIndex(options.conversationStorage, { logger }))
    : undefined;
  if (options.conversationStorage && conversationIndex) {
    options.conversationStorage.setIndexInvalidator((id, change) =>
      conversationIndex.invalidate(id, change),
    );
  }

  app.disable('x-powered-by');
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  app.use(rejectUnparsedBody());

  app.use('/api', createHealthRouter());
  if (options.conversationStorage && conversationIndex) {
    app.use('/api', createConversationRouter(options.conversationStorage, conversationIndex));
  }
  app.use('/api', createGenerationRouter(manager, { heartbeatMs: options.heartbeatMs }));

  app.locals.conversationStorage = options.conversationStorage;
  app.locals.conversationIndex = conversationIndex;

  app.use(notFoundHandler);
  app.use(
    createErrorHandler(logger, {
      persistentGenerationPost: manager instanceof PersistentGenerationManager,
    }),
  );

  // Kept as an internal app local for the entry point's graceful shutdown;
  // no route serializes app.locals or the manager's internal records.
  app.locals.generationManager = manager;
  return app;
}
