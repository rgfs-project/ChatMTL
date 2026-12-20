import { Router } from 'express';
import { z } from 'zod';

import {
  createGenerationCreated,
  createGenerationSnapshot,
  createModelsResponse,
  type GenerationSseEvent,
} from '@shared/generation';

import { GenerationManager, type GenerationObserver } from '../generations/generation-manager';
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

export interface GenerationRouteOptions {
  heartbeatMs?: number;
}

export function formatSseEvent(event: GenerationSseEvent): string {
  return `id: ${event.id}\nevent: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

function snapshotDto(snapshot: Parameters<typeof createGenerationSnapshot>[0]) {
  return createGenerationSnapshot(snapshot);
}

function routeId(value: string | string[] | undefined): string {
  return typeof value === 'string' ? value : '';
}

/** Model discovery and the server-owned generation/observation routes. */
export function createGenerationRouter(
  manager: GenerationManager,
  options: GenerationRouteOptions = {},
): Router {
  const router = Router();
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  if (!Number.isInteger(heartbeatMs) || heartbeatMs <= 0 || heartbeatMs > 15_000) {
    throw new TypeError('SSE heartbeat must be between 1 and 15000 ms');
  }

  router.get('/models', async (req, res, next) => {
    try {
      const models = await manager.listModels();
      res.status(200).json(createModelsResponse(models));
    } catch (error) {
      next(error);
    }
  });

  router.post('/generations', validateBody(startGenerationSchema), async (req, res, next) => {
    try {
      const created = await manager.start(req.body);
      res
        .status(202)
        .json(createGenerationCreated(created.generationId, created.assistantMessageId));
    } catch (error) {
      next(error);
    }
  });

  router.get('/generations/:id/stream', (req, res, next) => {
    const id = routeId(req.params.id);
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let cleanedUp = false;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (heartbeat !== null) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      // INV-06: this is observation cleanup only. Never call manager.cancel.
      manager.unobserve(id, observer);
    };

    const observer: GenerationObserver = {
      send(event) {
        if (res.writableEnded) return;
        try {
          res.write(formatSseEvent(event));
          if (event.event === 'terminal') {
            cleanup();
            res.end();
          }
        } catch {
          cleanup();
        }
      },
    };

    let observation: ReturnType<GenerationManager['observe']>;
    try {
      observation = manager.observe(id, observer);
    } catch (error) {
      next(error);
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.removeHeader('Content-Encoding');
    res.flushHeaders();

    res.write(formatSseEvent(observation.snapshotEvent));
    if (observation.terminal) {
      res.write(formatSseEvent(manager.terminalEvent(id)));
      cleanup();
      res.end();
      return;
    }

    heartbeat = setInterval(() => {
      if (res.writableEnded) {
        cleanup();
        return;
      }
      try {
        // SSE comments are heartbeats, not events, and therefore need no id.
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, heartbeatMs);
    heartbeat.unref?.();

    res.on('close', cleanup);
    res.on('error', cleanup);
    req.on('aborted', cleanup);
  });

  router.get('/generations/:id', (req, res, next) => {
    try {
      res.status(200).json(snapshotDto(manager.getSnapshot(routeId(req.params.id))));
    } catch (error) {
      next(error);
    }
  });

  router.post('/generations/:id/cancel', validateBody(emptyBodySchema), (req, res, next) => {
    try {
      res.status(200).json(snapshotDto(manager.cancel(routeId(req.params.id))));
    } catch (error) {
      next(error);
    }
  });

  return router;
}
