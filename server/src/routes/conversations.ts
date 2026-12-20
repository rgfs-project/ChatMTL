import { Router } from 'express';
import { z } from 'zod';

import {
  createConversationDetail,
  createConversationListResponse,
  isCanonicalUuid,
} from '@shared/conversation';
import { isValidTitle } from '@shared/conversation-format';

import { authenticatedRequest, type AuthMiddleware } from '../auth/types';
import type { ConversationRouteService } from '../conversations/conversation-service';
import { AppError } from '../errors/app-error';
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

/** Session-owned conversation CRUD; no route reads a user directory segment. */
export function createConversationRouter(
  service: ConversationRouteService,
  auth: AuthMiddleware,
): Router {
  const router = Router();

  router.get('/api/conversations', auth.requireAuth, async (req, res, next) => {
    try {
      const userId = authenticatedRequest(req).user.id;
      res.status(200).json(createConversationListResponse(await service.listConversations(userId)));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/api/conversations',
    auth.requireAuth,
    auth.requireCsrf,
    validateBody(createConversationBodySchema),
    async (req, res, next) => {
      try {
        const userId = authenticatedRequest(req).user.id;
        const created = await service.createConversation(userId);
        res.status(201).json(createConversationDetail(created.id, created.conversation));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/api/conversations/:id', auth.requireAuth, async (req, res, next) => {
    try {
      const userId = authenticatedRequest(req).user.id;
      const id = routeId(req.params.id);
      const conversation = await service.readConversation(userId, id);
      res.status(200).json(createConversationDetail(id, conversation.conversation));
    } catch (error) {
      next(error);
    }
  });

  router.patch(
    '/api/conversations/:id',
    auth.requireAuth,
    auth.requireCsrf,
    validateBody(renameConversationBodySchema),
    async (req, res, next) => {
      try {
        const userId = authenticatedRequest(req).user.id;
        const id = routeId(req.params.id);
        const renamed = await service.renameConversation(userId, id, req.body.title);
        res.status(200).json(createConversationDetail(id, renamed.conversation));
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    '/api/conversations/:id',
    auth.requireAuth,
    auth.requireCsrf,
    async (req, res, next) => {
      try {
        const userId = authenticatedRequest(req).user.id;
        const id = routeId(req.params.id);
        await service.deleteConversation(userId, id);
        res.status(204).end();
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
