import { Router, type Request, type Response } from 'express';
import { platformOrgsQuerySchema, rangeQuerySchema, type PlatformOrgsQuery } from '../analytics/analytics.schemas.js';
import * as platformAnalytics from '../analytics/platform-analytics.service.js';
import { sendSuccess } from '../../utils/api-response.js';
import { authenticate, requirePermission, requireVerifiedEmail } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { listPlatformAuditLogsQuerySchema } from '../audit/audit.schemas.js';
import * as ctrl from './platform.controller.js';
import {
  listOrganizationsQuerySchema,
  listUsersQuerySchema,
  organizationIdParamSchema,
  updateActiveStatusSchema,
  userIdParamSchema,
} from './platform.schemas.js';
import { updatePlatformSettingsSchema } from './platform-settings.service.js';

/** SUPER_ADMIN only. Every route requires an explicit platform permission and a verified email. */
export const platformRouter = Router();

platformRouter.use(authenticate, requireVerifiedEmail);

platformRouter.get('/stats', requirePermission('platform:stats:read'), ctrl.stats);

platformRouter.get(
  '/organizations',
  requirePermission('platform:organizations:read'),
  validate({ query: listOrganizationsQuerySchema }),
  ctrl.listOrganizations,
);
platformRouter.get(
  '/organizations/:organizationId',
  requirePermission('platform:organizations:read'),
  validate({ params: organizationIdParamSchema }),
  ctrl.getOrganization,
);
platformRouter.patch(
  '/organizations/:organizationId/status',
  requirePermission('platform:organizations:manage'),
  validate({ params: organizationIdParamSchema, body: updateActiveStatusSchema }),
  ctrl.setOrganizationStatus,
);

platformRouter.get('/users', requirePermission('platform:users:read'), validate({ query: listUsersQuerySchema }), ctrl.listUsers);
platformRouter.get('/users/:userId', requirePermission('platform:users:read'), validate({ params: userIdParamSchema }), ctrl.getUser);
platformRouter.patch(
  '/users/:userId/status',
  requirePermission('platform:users:manage'),
  validate({ params: userIdParamSchema, body: updateActiveStatusSchema }),
  ctrl.setUserStatus,
);

platformRouter.get('/settings', requirePermission('platform:settings:manage'), ctrl.getSettings);
platformRouter.patch(
  '/settings',
  requirePermission('platform:settings:manage'),
  validate({ body: updatePlatformSettingsSchema }),
  ctrl.updateSettings,
);

platformRouter.get(
  '/audit-logs',
  requirePermission('platform:audit:read'),
  validate({ query: listPlatformAuditLogsQuerySchema }),
  ctrl.listAuditLogs,
);

// ── Platform analytics & monitoring (aggregates only; SUPER_ADMIN) ──
const range = validate({ query: rangeQuerySchema });
const stats = requirePermission('platform:stats:read');
platformRouter.get('/analytics/overview', stats, range, async (req: Request, res: Response) => {
  sendSuccess(res, await platformAnalytics.platformOverview(req.query));
});
platformRouter.get('/analytics/trends', stats, range, async (req: Request, res: Response) => {
  sendSuccess(res, await platformAnalytics.platformTrends(req.query));
});
platformRouter.get('/analytics/organizations', stats, validate({ query: platformOrgsQuerySchema }), async (req: Request, res: Response) => {
  const { items, meta, range: r } = await platformAnalytics.organizationActivity(req.query as unknown as PlatformOrgsQuery);
  sendSuccess(res, items, 200, { pagination: meta, range: r });
});
platformRouter.get('/analytics/ai-usage', stats, range, async (req: Request, res: Response) => {
  sendSuccess(res, await platformAnalytics.platformAiUsage(req.query));
});
platformRouter.get('/system', stats, async (_req: Request, res: Response) => {
  sendSuccess(res, await platformAnalytics.systemStatus());
});
