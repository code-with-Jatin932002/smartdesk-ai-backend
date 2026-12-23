import { Router } from 'express';
import { requirePermission } from '../../middleware/authenticate.js';
import { aiRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import * as ctrl from './ticket-ai.controller.js';
import { approveReplySchema, decisionSchema, generateSchema, insightParamSchema, ticketParamSchema } from './ticket-ai.schemas.js';

/**
 * Mounted at /tickets/:ticketId/ai (after authenticate + requireOrganization).
 * Staff only (ai:recommendations); the ticket must also be visible to the caller (404 otherwise).
 * Generation endpoints call the AI provider and are rate-limited per user.
 */
export const ticketAiRouter = Router({ mergeParams: true });
const byTicket = validate({ params: ticketParamSchema });
const generate = [aiRateLimiter, validate({ params: ticketParamSchema, body: generateSchema })];

ticketAiRouter.use(requirePermission('ai:recommendations'));
ticketAiRouter.get('/insights', byTicket, ctrl.list);
ticketAiRouter.post('/triage', ...generate, ctrl.triage);
ticketAiRouter.post('/summary', ...generate, ctrl.summary);
ticketAiRouter.post('/resolution', ...generate, ctrl.resolution);
ticketAiRouter.get('/similar', aiRateLimiter, byTicket, ctrl.similar);
ticketAiRouter.post('/insights/:insightId/decision', validate({ params: insightParamSchema, body: decisionSchema }), ctrl.decide);
ticketAiRouter.post('/resolution/reply', validate({ params: ticketParamSchema, body: approveReplySchema }), ctrl.approveReply);
