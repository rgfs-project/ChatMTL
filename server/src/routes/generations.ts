import { Router } from 'express';
import { z } from 'zod';

import { isCanonicalUuid } from '@shared/conversation';
import {
  createGenerationCreated,
  createGenerationSnapshot,
  createModelsResponse,
  createPersistentGenerationCreated,
  createProviderModelsResponse,
  createProvidersResponse,
  type GenerationSseEvent,
} from '@shared/generation';

import { authenticatedRequest, type AuthMiddleware } from '../auth/types';
import { AppError } from '../errors/app-error';
import type { GenerationObserver } from '../generations/generation-manager';
import type { GenerationRouteService } from '../generations/generation-service';
import { persistentGenerationInputSchema } from '../generations/persistent-generation-manager';
import type { ProviderRegistry } from '../providers/registry';
import { strictObject, validateBody } from '../validation';

export const generationMessageSchema = strictObject({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string().max(100_000),
});

export const startGenerationSchema = strictObject({
  model: z
    .string()
    .min(1)
    .max(256)
    .refine((value) => value.trim().length > 0, 'Model must not be blank'),
  messages: z.array(generationMessageSchema).min(1).max(100),
});

const emptyBodySchema = z.strictObject({}).optional();

function validatePersistentBody(schema: typeof persistentGenerationInputSchema) {
  const validate = validateBody(schema);
  return (
    req: Parameters<typeof validate>[0],
    res: Parameters<typeof validate>[1],
    next: Parameters<typeof validate>[2],
  ) => {
    validate(req, res, (error?: unknown) => {
      if (error instanceof AppError) {
        next(
          new AppError(error.status, error.code, error.message, {
            ...error.details,
            persistence: 'none',
          }),
        );
        return;
      }
      next(error);
    });
  };
}

export interface GenerationRouteOptions {
  heartbeatMs?: number;
  providerRegistry?: ProviderRegistry;
}

export function formatSseEvent(event: GenerationSseEvent): string {
  return `id: ${event.id}\nevent: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

function snapshotDto(snapshot: Parameters<typeof createGenerationSnapshot>[0]) {
  return createGenerationSnapshot(snapshot);
}

function routeId(value: string | string[] | undefined): string {
  const id = typeof value === 'string' ? value : '';
  if (!isCanonicalUuid(id)) throw AppError.generationNotFound();
  return id;
}

/** Model discovery and owner-checked generation/observation routes. */
export function createGenerationRouter(
  manager: GenerationRouteService,
  auth: AuthMiddleware,
  options: GenerationRouteOptions = {},
): Router {
  const router = Router();
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  if (!Number.isInteger(heartbeatMs) || heartbeatMs <= 0 || heartbeatMs > 15_000) {
    throw new TypeError('SSE heartbeat must be between 1 and 15000 ms');
  }

  if (options.providerRegistry !== undefined) {
    router.get('/api/providers', auth.requireAuth, async (req, res, next) => {
      try {
        authenticatedRequest(req);
        const providers = await options.providerRegistry?.listProviders();
        res.status(200).json(createProvidersResponse(providers ?? []));
      } catch (error) {
        next(error);
      }
    });
  }

  router.get('/api/models', auth.requireAuth, async (req, res, next) => {
    try {
      const userId = authenticatedRequest(req).user.id;
      if (options.providerRegistry !== undefined) {
        const groups = await options.providerRegistry.listProviderModels();
        // Preserve the Phase 2/3 no-provider error; configured but unreachable
        // providers instead receive their own unavailable/empty group.
        if (groups.length === 0) throw AppError.providerUnavailable();
        res.status(200).json(createProviderModelsResponse(groups));
        return;
      }
      const models = await manager.listModels(userId);
      res.status(200).json(createModelsResponse(models));
    } catch (error) {
      next(error);
    }
  });

  if (manager.kind === 'persistent') {
    router.post(
      '/api/generations',
      auth.requireAuth,
      auth.requireCsrf,
      validatePersistentBody(persistentGenerationInputSchema),
      async (req, res, next) => {
        try {
          const userId = authenticatedRequest(req).user.id;
          let responseAttempted = false;
          const created = await manager.startConversation(userId, req.body, {
            afterAccept: (accepted) => {
              responseAttempted = true;
              res
                .status(202)
                .json(
                  createPersistentGenerationCreated(
                    accepted.generationId,
                    accepted.userMessageId,
                    accepted.assistantMessageId,
                  ),
                );
            },
          });
          if (!responseAttempted && !res.headersSent) {
            res
              .status(202)
              .json(
                createPersistentGenerationCreated(
                  created.generationId,
                  created.userMessageId,
                  created.assistantMessageId,
                ),
              );
          }
        } catch (error) {
          next(error);
        }
      },
    );
  } else {
    router.post(
      '/api/generations',
      auth.requireAuth,
      auth.requireCsrf,
      validateBody(startGenerationSchema),
      async (req, res, next) => {
        try {
          const userId = authenticatedRequest(req).user.id;
          const created = await manager.start(userId, req.body);
          res
            .status(202)
            .json(createGenerationCreated(created.generationId, created.assistantMessageId));
        } catch (error) {
          next(error);
        }
      },
    );
  }

  router.get('/api/generations/:id/stream', auth.requireAuth, async (req, res, next) => {
    const userId = authenticatedRequest(req).user.id;
    const id = routeId(req.params.id);
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let cleanedUp = false;
    let observing = false;
    let initialOpen = false;
    const pending: GenerationSseEvent[] = [];

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (heartbeat !== null) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      // INV-06: observation cleanup only; never call manager.cancel.
      if (observing) manager.unobserve(userId, id, observer);
    };

    const writeEvent = (event: GenerationSseEvent): boolean => {
      if (res.writableEnded) return false;
      try {
        res.write(formatSseEvent(event));
        if (event.event === 'terminal') {
          cleanup();
          res.end();
          return false;
        }
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    const observer: GenerationObserver = {
      send(event) {
        // The attach's control/replay envelope is always written first. Live
        // queues drain only after that envelope and any replayed suffix.
        if (!initialOpen) {
          pending.push(event);
          return;
        }
        writeEvent(event);
      },
    };

    try {
      const rawCursor = req.header('Last-Event-ID');
      let cursor: number | undefined;
      if (rawCursor !== undefined) {
        const text = rawCursor.trim();
        cursor = /^(0|[1-9][0-9]*)$/.test(text) ? Number(text) : -1;
        if (!Number.isSafeInteger(cursor)) cursor = -1;
      }
      // Ownership and record existence are established before SSE headers.
      const observation =
        manager.observeWithCursor === undefined
          ? await manager.observe(userId, id, observer)
          : await manager.observeWithCursor(userId, id, observer, cursor);
      observing = true;
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.removeHeader('Content-Encoding');
      res.flushHeaders();

      const initial = observation.events ?? [observation.snapshotEvent];
      for (const event of initial) {
        if (!writeEvent(event)) return;
      }
      if (observation.terminal && observation.events === undefined) {
        writeEvent(await manager.terminalEvent(userId, id));
        return;
      }
      initialOpen = true;
      for (const event of pending.splice(0)) {
        if (!writeEvent(event)) return;
      }
      if (res.writableEnded) return;

      heartbeat = setInterval(() => {
        if (res.writableEnded) {
          cleanup();
          return;
        }
        try {
          res.write(': ping\n\n');
        } catch {
          cleanup();
        }
      }, heartbeatMs);
      heartbeat.unref?.();

      res.on('close', cleanup);
      res.on('error', cleanup);
      req.on('aborted', cleanup);
    } catch (error) {
      cleanup();
      next(error);
    }
  });

  router.get('/api/generations/:id', auth.requireAuth, async (req, res, next) => {
    try {
      const userId = authenticatedRequest(req).user.id;
      const snapshot = await manager.getSnapshot(userId, routeId(req.params.id));
      res.status(200).json(snapshotDto(snapshot));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/api/generations/:id/cancel',
    auth.requireAuth,
    auth.requireCsrf,
    validateBody(emptyBodySchema),
    async (req, res, next) => {
      try {
        const userId = authenticatedRequest(req).user.id;
        const snapshot = await manager.cancel(userId, routeId(req.params.id));
        res.status(200).json(snapshotDto(snapshot));
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
