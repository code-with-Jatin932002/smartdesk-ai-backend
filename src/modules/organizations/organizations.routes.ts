import { Router } from 'express';
import { authenticate, requireOrganization, requirePermission } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { listAuditLogsQuerySchema } from '../audit/audit.schemas.js';
import { invitationsAdminRouter } from '../invitations/invitations.routes.js';
import { updateOrganizationSettingsSchema } from './organization-settings.js';
import * as ctrl from './organizations.controller.js';
import {
  listMembersQuerySchema,
  membershipIdParamSchema,
  updateMemberRoleSchema,
  updateMemberStatusSchema,
  updateOrganizationSchema,
} from './organizations.schemas.js';

// There is deliberately no /organizations/:organizationId route: the organization
// is always the one bound to the caller's authenticated session ("current").
export const organizationsRouter = Router();

organizationsRouter.use(authenticate, requireOrganization);

organizationsRouter.get('/current', requirePermission('organization:read'), ctrl.getCurrent);
organizationsRouter.patch(
  '/current',
  requirePermission('organization:update'),
  validate({ body: updateOrganizationSchema }),
  ctrl.updateCurrent,
);

organizationsRouter.get('/current/settings', requirePermission('organization:settings:read'), ctrl.getSettings);
organizationsRouter.patch(
  '/current/settings',
  requirePermission('organization:settings:manage'),
  validate({ body: updateOrganizationSettingsSchema }),
  ctrl.updateSettings,
);

organizationsRouter.get(
  '/current/members',
  requirePermission('members:read'),
  validate({ query: listMembersQuerySchema }),
  ctrl.listMembers,
);
organizationsRouter.get(
  '/current/members/:membershipId',
  requirePermission('members:read'),
  validate({ params: membershipIdParamSchema }),
  ctrl.getMember,
);
organizationsRouter.patch(
  '/current/members/:membershipId/status',
  requirePermission('members:update_status'),
  validate({ params: membershipIdParamSchema, body: updateMemberStatusSchema }),
  ctrl.updateMemberStatus,
);
organizationsRouter.patch(
  '/current/members/:membershipId/role',
  requirePermission('members:update_role'),
  validate({ params: membershipIdParamSchema, body: updateMemberRoleSchema }),
  ctrl.updateMemberRole,
);

organizationsRouter.get(
  '/current/audit-logs',
  requirePermission('audit:read'),
  validate({ query: listAuditLogsQuerySchema }),
  ctrl.listAuditLogs,
);

organizationsRouter.use('/current/invitations', invitationsAdminRouter);
