import { Router } from 'express';
import { authenticate, requireOrganization, requirePermission } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import * as ctrl from './teams.controller.js';
import {
  addTeamMemberSchema,
  createTeamSchema,
  listTeamsQuerySchema,
  teamIdParamSchema,
  teamMemberParamSchema,
  updateTeamSchema,
} from './teams.schemas.js';

export const teamsRouter = Router();

teamsRouter.use(authenticate, requireOrganization);

teamsRouter.get('/', requirePermission('teams:read'), validate({ query: listTeamsQuerySchema }), ctrl.list);
teamsRouter.post('/', requirePermission('teams:manage'), validate({ body: createTeamSchema }), ctrl.create);
teamsRouter.get('/:teamId', requirePermission('teams:read'), validate({ params: teamIdParamSchema }), ctrl.get);
teamsRouter.patch('/:teamId', requirePermission('teams:manage'), validate({ params: teamIdParamSchema, body: updateTeamSchema }), ctrl.update);
teamsRouter.delete('/:teamId', requirePermission('teams:manage'), validate({ params: teamIdParamSchema }), ctrl.remove);
teamsRouter.post(
  '/:teamId/members',
  requirePermission('teams:manage'),
  validate({ params: teamIdParamSchema, body: addTeamMemberSchema }),
  ctrl.addMember,
);
teamsRouter.delete(
  '/:teamId/members/:membershipId',
  requirePermission('teams:manage'),
  validate({ params: teamMemberParamSchema }),
  ctrl.removeMember,
);
