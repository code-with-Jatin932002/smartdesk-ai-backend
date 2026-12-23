import type { Request, Response } from 'express';
import { sendCreated, sendMessage, sendSuccess } from '../../utils/api-response.js';
import { getRequestMeta, getTenantAuth } from '../../utils/request.js';
import type { CreateTeamInput, ListTeamsQuery, UpdateTeamInput } from './teams.schemas.js';
import * as service from './teams.service.js';

const params = (req: Request) => req.params as { teamId: string; membershipId?: string };

export async function list(req: Request, res: Response) {
  const { items, meta } = await service.listTeams(getTenantAuth(req), req.query as unknown as ListTeamsQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}

export async function get(req: Request, res: Response) {
  sendSuccess(res, await service.getTeam(getTenantAuth(req), params(req).teamId));
}

export async function create(req: Request, res: Response) {
  sendCreated(res, await service.createTeam(getTenantAuth(req), req.body as CreateTeamInput, getRequestMeta(req)));
}

export async function update(req: Request, res: Response) {
  sendSuccess(res, await service.updateTeam(getTenantAuth(req), params(req).teamId, req.body as UpdateTeamInput, getRequestMeta(req)));
}

export async function remove(req: Request, res: Response) {
  await service.deleteTeam(getTenantAuth(req), params(req).teamId, getRequestMeta(req));
  sendMessage(res, 'Team deleted');
}

export async function addMember(req: Request, res: Response) {
  const { membershipId } = req.body as { membershipId: string };
  sendSuccess(res, await service.addTeamMember(getTenantAuth(req), params(req).teamId, membershipId, getRequestMeta(req)));
}

export async function removeMember(req: Request, res: Response) {
  const { teamId, membershipId } = params(req);
  await service.removeTeamMember(getTenantAuth(req), teamId, membershipId!, getRequestMeta(req));
  sendMessage(res, 'Member removed from team');
}
