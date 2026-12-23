import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate, requireOrganization } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { sendMessage, sendSuccess } from '../../utils/api-response.js';
import { paginationQuerySchema } from '../../utils/pagination.js';
import { getRequestMeta, getTenantAuth } from '../../utils/request.js';
import { updatePreferencesSchema } from './notification-preferences.js';
import * as service from './notifications.service.js';

/** Every route acts on the caller's OWN notifications (recipient = authenticated membership). */
export const notificationsRouter = Router();
notificationsRouter.use(authenticate, requireOrganization);

const listQuery = paginationQuerySchema.extend({ unread: z.enum(['true', 'false']).transform((v) => v === 'true').optional() });
const idParam = z.object({ notificationId: z.uuid() });

notificationsRouter.get('/', validate({ query: listQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await service.listNotifications(getTenantAuth(req), req.query as unknown as z.infer<typeof listQuery>);
  sendSuccess(res, items, 200, meta);
});
notificationsRouter.get('/unread-count', async (req: Request, res: Response) => {
  sendSuccess(res, await service.unreadCount(getTenantAuth(req)));
});
notificationsRouter.post('/read-all', async (req: Request, res: Response) => {
  sendSuccess(res, await service.markAllRead(getTenantAuth(req)));
});
notificationsRouter.post('/:notificationId/read', validate({ params: idParam }), async (req: Request, res: Response) => {
  await service.markRead(getTenantAuth(req), (req.params as { notificationId: string }).notificationId);
  sendMessage(res, 'Notification marked as read');
});
notificationsRouter.get('/preferences', async (req: Request, res: Response) => {
  sendSuccess(res, await service.getPreferences(getTenantAuth(req)));
});
notificationsRouter.patch('/preferences', validate({ body: updatePreferencesSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await service.updatePreferences(getTenantAuth(req), req.body as z.infer<typeof updatePreferencesSchema>, getRequestMeta(req)));
});
