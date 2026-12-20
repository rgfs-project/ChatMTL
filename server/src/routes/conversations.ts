import { Router } from 'express';
import { z } from 'zod';

import {
  createConversationDetail,
  createConversationListResponse,
  isCanonicalUuid,
} from '@shared/conversation';
import { isValidTitle } from '@shared/conversation-format';

import type { ConversationIndex } from '../conversations/conversation-index';
import { AppError } from '../errors/app-error';
import type { ConversationStorage } from '../storage/conversation-storage';
import { strictObject, validateBody } from '../validation';

export const createConversationBodySchema = strictObject({}).optional();
export const renameConversationBodySchema = strictObject({
  title: z.string().refine(isValidTitle, 'Title must be 1–200 characters without line breaks'),
});

function routeId(value: string | string[] | undefined): string {
  const id = typeof value === 'string' ? value : '';
  if (!isCanonicalUuid(id)) throw AppError.notFound('Conversation not found');
  return id;
}

/** Strict, local-identity-only conversation CRUD routes (Phase 3). */
export function createConversationRouter(
  storage: ConversationStorage,
  index: ConversationIndex,
): Router {
  const router = Router();

  router.get('/conversations', async (_req, res, next) => {
    try {
      res.status(200).json(createConversationListResponse(await index.list()));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/conversations',
    validateBody(createConversationBodySchema),
    async (_req, res, next) => {
      try {
        const created = await storage.createConversation();
        res.status(201).json(createConversationDetail(created.id, created.conversation));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/conversations/:id', async (req, res, next) => {
    try {
      const id = routeId(req.params.id);
      const conversation = await storage.read(id);
      res.status(200).json(createConversationDetail(id, conversation.conversation));
    } catch (error) {
      next(error);
    }
  });

  router.patch(
    '/conversations/:id',
    validateBody(renameConversationBodySchema),
    async (req, res, next) => {
      try {
        const id = routeId(req.params.id);
        const renamed = await storage.renameConversation(id, req.body.title);
        res.status(200).json(createConversationDetail(id, renamed.conversation));
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete('/conversations/:id', async (req, res, next) => {
    try {
      const id = routeId(req.params.id);
      await storage.deleteConversation(id);
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  return router;
}
