import { Router } from 'express';
import { requirePermission } from '../../middleware/authenticate.js';
import { authRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import * as ctrl from './invitations.controller.js';
import {
  acceptInvitationSchema,
  createInvitationSchema,
  invitationIdParamSchema,
  listInvitationsQuerySchema,
  previewInvitationSchema,
} from './invitations.schemas.js';

/** Mounted at /organizations/current/invitations (parent router already authenticates + requires an org). */
export const invitationsAdminRouter = Router();

invitationsAdminRouter.get('/', requirePermission('members:read'), validate({ query: listInvitationsQuerySchema }), ctrl.list);
invitationsAdminRouter.post('/', requirePermission('members:invite'), validate({ body: createInvitationSchema }), ctrl.create);
invitationsAdminRouter.post(
  '/:invitationId/resend',
  requirePermission('members:invite'),
  validate({ params: invitationIdParamSchema }),
  ctrl.resend,
);
invitationsAdminRouter.delete(
  '/:invitationId',
  requirePermission('members:invite'),
  validate({ params: invitationIdParamSchema }),
  ctrl.revoke,
);

/** Public, token-based. Tokens travel in the body (not the URL) so they never land in access logs. */
export const invitationsPublicRouter = Router();

invitationsPublicRouter.post('/preview', authRateLimiter, validate({ body: previewInvitationSchema }), ctrl.preview);
invitationsPublicRouter.post('/accept', authRateLimiter, validate({ body: acceptInvitationSchema }), ctrl.accept);
