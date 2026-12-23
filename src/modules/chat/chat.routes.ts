import { Router } from 'express';
import { authenticate, requireOrganization, requirePermission } from '../../middleware/authenticate.js';
import { aiRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import * as ctrl from './chat.controller.js';
import * as ticketAiCtrl from '../ticket-ai/ticket-ai.controller.js';
import {
  conversationIdParamSchema,
  createTicketFromConversationSchema,
  feedbackSchema,
  listConversationsQuerySchema,
  messageParamSchema,
  renameConversationSchema,
  sendMessageSchema,
  startConversationSchema,
  usageQuerySchema,
} from './chat.schemas.js';

/** AI support assistant. Conversations are private to the user who started them. */
export const conversationsRouter = Router();
const byId = validate({ params: conversationIdParamSchema });

conversationsRouter.use(authenticate, requireOrganization, requirePermission('ai:chat'));

conversationsRouter.get('/', validate({ query: listConversationsQuerySchema }), ctrl.list);
conversationsRouter.post('/', aiRateLimiter, validate({ body: startConversationSchema }), ctrl.start);
conversationsRouter.get('/:conversationId', byId, ctrl.get);
conversationsRouter.patch('/:conversationId', validate({ params: conversationIdParamSchema, body: renameConversationSchema }), ctrl.rename);
conversationsRouter.post('/:conversationId/messages', aiRateLimiter, validate({ params: conversationIdParamSchema, body: sendMessageSchema }), ctrl.send);
conversationsRouter.post('/:conversationId/messages/:messageId/feedback', validate({ params: messageParamSchema, body: feedbackSchema }), ctrl.feedback);
conversationsRouter.post('/:conversationId/resolve', byId, ctrl.resolve);
conversationsRouter.post('/:conversationId/close', byId, ctrl.close);
conversationsRouter.post(
  '/:conversationId/ticket',
  requirePermission('tickets:create'),
  validate({ params: conversationIdParamSchema, body: createTicketFromConversationSchema }),
  ctrl.createTicket,
);

/** Organization-level AI administration (no secrets are ever returned). */
export const aiAdminRouter = Router();
aiAdminRouter.use(authenticate, requireOrganization);
aiAdminRouter.get('/usage', requirePermission('analytics:read'), validate({ query: usageQuerySchema }), ctrl.usage);
aiAdminRouter.get('/status', requirePermission('organization:settings:read'), ctrl.status);
aiAdminRouter.post('/similar-tickets/backfill', requirePermission('organization:settings:manage'), ticketAiCtrl.backfill);
