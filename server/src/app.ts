import express, { type Express, type RequestHandler } from 'express';

import type { AuthService } from './auth/auth-service';
import type { AuthMiddleware } from './auth/types';
import { ConversationIndex } from './conversations/conversation-index';
import {
  SingleUserConversationService,
  type ConversationRouteService,
} from './conversations/conversation-service';
import { AppError } from './errors/app-error';
import type { GenerationRouteService } from './generations/generation-service';
import type { Logger } from './logger';
import type { ProviderRegistry } from './providers/registry';
import { createErrorHandler } from './middleware/error-handler';
import { notFoundHandler } from './middleware/not-found';
import { createAuthRouter } from './routes/auth';
import { createConversationRouter } from './routes/conversations';
import { createGenerationRouter } from './routes/generations';
import { createHealthRouter } from './routes/health';
import type { ConversationStorage } from './storage/conversation-storage';
import { rejectUnparsedBody } from './validation';

/** JSON body size limit for all routes (Phase 1 decision: 100kb). */
export const JSON_BODY_LIMIT = '100kb';

export interface AppOptions {
  generationManager?: GenerationRouteService;
  providerRegistry?: ProviderRegistry;
  heartbeatMs?: number;
  conversationService?: ConversationRouteService;
  /** Retained for explicit Phase 3 adapters; production passes the façade. */
  conversationStorage?: ConversationStorage;
  conversationIndex?: ConversationIndex;
  auth?: AuthMiddleware;
  authService?: AuthService;
}

function deniedAuth(): AuthMiddleware {
  const requireAuth: RequestHandler = (_req, _res, next) => {
    next(AppError.unauthenticated());
  };
  const requireCsrf: RequestHandler = (_req, _res, next) => {
    next(AppError.csrfInvalid());
  };
  const requireSameOrigin: RequestHandler = (_req, _res, next) => {
    next(AppError.csrfInvalid('Same-origin request required'));
  };
  return { requireAuth, requireCsrf, requireSameOrigin };
}

/** Builds the application with public routes explicit and all others guarded. */
export function createApp(logger: Logger, options: AppOptions = {}): Express {
  const app = express();
  const auth = options.auth ?? options.authService ?? deniedAuth();
  let conversationService = options.conversationService;
  let conversationIndex = options.conversationIndex;
  if (conversationService === undefined && options.conversationStorage !== undefined) {
    conversationIndex ??= new ConversationIndex(options.conversationStorage, { logger });
    conversationService = new SingleUserConversationService(
      options.conversationStorage,
      conversationIndex,
    );
    options.conversationStorage.setIndexInvalidator((id, change) =>
      conversationIndex?.invalidate(id, change),
    );
  }

  app.disable('x-powered-by');
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  app.use(rejectUnparsedBody());

  app.use(createHealthRouter());
  if (options.authService !== undefined) app.use(createAuthRouter(options.authService));
  if (conversationService !== undefined) {
    app.use(createConversationRouter(conversationService, auth));
  }
  if (options.generationManager !== undefined) {
    app.use(
      createGenerationRouter(options.generationManager, auth, {
        heartbeatMs: options.heartbeatMs,
        providerRegistry: options.providerRegistry,
      }),
    );
  }

  app.locals.conversationStorage = options.conversationStorage;
  app.locals.conversationService = conversationService;
  app.locals.conversationIndex = conversationIndex;
  app.locals.auth = auth;
  app.locals.authService = options.authService;
  app.locals.generationManager = options.generationManager;
  app.locals.providerRegistry = options.providerRegistry;

  app.use(notFoundHandler);
  app.use(
    createErrorHandler(logger, {
      persistentGenerationPost: options.generationManager?.kind === 'persistent',
    }),
  );

  return app;
}
