import { Router } from 'express';
import { authenticate, requireAnyPermission, requireOrganization, requirePermission } from '../../middleware/authenticate.js';
import { uploadAttachments } from '../../middleware/upload.js';
import { validate } from '../../middleware/validate.js';
import { getTenantAuth } from '../../utils/request.js';
import { loadVisibleTicket } from './ticket-access.js';
import { ticketAiRouter } from '../ticket-ai/ticket-ai.routes.js';
import * as ctrl from './tickets.controller.js';
import {
  assignTicketSchema,
  attachmentParamSchema,
  changeStatusSchema,
  createCommentSchema,
  createTicketSchema,
  listSubResourceQuerySchema,
  listTicketsQuerySchema,
  reopenTicketSchema,
  resolveTicketSchema,
  ticketIdParamSchema,
  updateTicketSchema,
} from './tickets.schemas.js';

/**
 * Two layers of authorization:
 *  1. Route guards (below): the role must hold a relevant permission at all.
 *  2. Object-level checks (services + ticket-access.policy): this caller, this ticket.
 * Tickets outside the caller's scope return 404.
 */
export const ticketsRouter = Router();

const canReadTickets = requireAnyPermission('tickets:read:own', 'tickets:read:assigned', 'tickets:read:team', 'tickets:read:all');
const byId = validate({ params: ticketIdParamSchema });

ticketsRouter.use(authenticate, requireOrganization);

// AI suggestions for staff (classification, priority, summary, resolution assistant)
ticketsRouter.use('/:ticketId/ai', ticketAiRouter);

ticketsRouter.post('/', requirePermission('tickets:create'), validate({ body: createTicketSchema }), ctrl.create);
ticketsRouter.get('/', canReadTickets, validate({ query: listTicketsQuerySchema }), ctrl.list);
ticketsRouter.get('/:ticketId', canReadTickets, byId, ctrl.get);
ticketsRouter.patch('/:ticketId', canReadTickets, validate({ params: ticketIdParamSchema, body: updateTicketSchema }), ctrl.update);

ticketsRouter.post('/:ticketId/assign', requirePermission('tickets:assign'), validate({ params: ticketIdParamSchema, body: assignTicketSchema }), ctrl.assign);
ticketsRouter.get('/:ticketId/assignment-suggestions', requirePermission('tickets:assign'), byId, ctrl.assignmentSuggestions);
ticketsRouter.post('/:ticketId/accept', requirePermission('tickets:accept'), byId, ctrl.accept);
ticketsRouter.patch('/:ticketId/status', canReadTickets, validate({ params: ticketIdParamSchema, body: changeStatusSchema }), ctrl.changeStatus);
ticketsRouter.post('/:ticketId/resolve', requirePermission('tickets:resolve'), validate({ params: ticketIdParamSchema, body: resolveTicketSchema }), ctrl.resolve);
ticketsRouter.post('/:ticketId/reopen', canReadTickets, validate({ params: ticketIdParamSchema, body: reopenTicketSchema }), ctrl.reopen);

ticketsRouter.get('/:ticketId/comments', canReadTickets, validate({ params: ticketIdParamSchema, query: listSubResourceQuerySchema }), ctrl.listComments);
ticketsRouter.post(
  '/:ticketId/comments',
  requireAnyPermission('tickets:reply:own', 'tickets:comment', 'tickets:internal_note'),
  validate({ params: ticketIdParamSchema, body: createCommentSchema }),
  ctrl.addComment,
);
ticketsRouter.get('/:ticketId/activities', canReadTickets, validate({ params: ticketIdParamSchema, query: listSubResourceQuerySchema }), ctrl.listActivities);

ticketsRouter.get('/:ticketId/attachments', canReadTickets, byId, ctrl.listAttachments);
ticketsRouter.post(
  '/:ticketId/attachments',
  requireAnyPermission('tickets:reply:own', 'tickets:comment', 'tickets:internal_note'),
  byId,
  // Reject callers who cannot see the ticket BEFORE buffering any upload bytes.
  async (req, _res, next) => {
    await loadVisibleTicket(getTenantAuth(req), (req.params as { ticketId: string }).ticketId);
    next();
  },
  uploadAttachments,
  ctrl.uploadAttachments,
);
ticketsRouter.get('/:ticketId/attachments/:attachmentId/download', canReadTickets, validate({ params: attachmentParamSchema }), ctrl.downloadAttachment);
ticketsRouter.delete('/:ticketId/attachments/:attachmentId', canReadTickets, validate({ params: attachmentParamSchema }), ctrl.deleteAttachment);
