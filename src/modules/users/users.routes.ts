import { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/authenticate.js';
import { authRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import * as ctrl from './users.controller.js';
import { changePasswordSchema, updateProfileSchema } from './users.schemas.js';

export const usersRouter = Router();

usersRouter.use(authenticate);
usersRouter.get('/me', ctrl.getMe);
usersRouter.get('/me/permissions', ctrl.getMyPermissions);
usersRouter.get('/me/organizations', ctrl.getMyOrganizations);
usersRouter.patch('/me', requirePermission('profile:manage'), validate({ body: updateProfileSchema }), ctrl.updateMe);
usersRouter.post(
  '/me/change-password',
  authRateLimiter,
  requirePermission('profile:manage'),
  validate({ body: changePasswordSchema }),
  ctrl.changeMyPassword,
);
