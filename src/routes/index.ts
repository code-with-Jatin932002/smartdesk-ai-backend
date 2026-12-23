import { Router } from 'express';
import { authRouter } from '../modules/auth/auth.routes.js';
import { aiAdminRouter, conversationsRouter } from '../modules/chat/chat.routes.js';
import { invitationsPublicRouter } from '../modules/invitations/invitations.routes.js';
import { kbRouter } from '../modules/kb/kb.routes.js';
import { organizationsRouter } from '../modules/organizations/organizations.routes.js';
import { analyticsRouter } from '../modules/analytics/analytics.routes.js';
import { notificationsRouter } from '../modules/notifications/notifications.routes.js';
import { platformRouter } from '../modules/platform/platform.routes.js';
import { teamsRouter } from '../modules/teams/teams.routes.js';
import { ticketsRouter } from '../modules/tickets/tickets.routes.js';
import { usersRouter } from '../modules/users/users.routes.js';

/** /api/v1 – register every module router here. */
export const v1Router = Router();

v1Router.use('/auth', authRouter);
v1Router.use('/invitations', invitationsPublicRouter);
v1Router.use('/users', usersRouter);
v1Router.use('/organizations', organizationsRouter);
v1Router.use('/teams', teamsRouter);
v1Router.use('/tickets', ticketsRouter);
v1Router.use('/kb', kbRouter);
v1Router.use('/conversations', conversationsRouter);
v1Router.use('/ai', aiAdminRouter);
v1Router.use('/notifications', notificationsRouter);
v1Router.use('/analytics', analyticsRouter);
v1Router.use('/platform', platformRouter);
