import type { Request, Response } from 'express';
import { sendSuccess } from '../../utils/api-response.js';
import { getRequestMeta, getTenantAuth } from '../../utils/request.js';
import { listOrganizationAuditLogs } from '../audit/audit.query.js';
import type { ListAuditLogsQuery } from '../audit/audit.schemas.js';
import type { UpdateOrganizationSettingsInput } from './organization-settings.js';
import type {
  ListMembersQuery,
  UpdateMemberRoleInput,
  UpdateMemberStatusInput,
  UpdateOrganizationInput,
} from './organizations.schemas.js';
import * as service from './organizations.service.js';

const membershipId = (req: Request) => (req.params as { membershipId: string }).membershipId;

export async function getCurrent(req: Request, res: Response) {
  sendSuccess(res, await service.getCurrentOrganization(getTenantAuth(req)));
}

export async function updateCurrent(req: Request, res: Response) {
  sendSuccess(res, await service.updateCurrentOrganization(getTenantAuth(req), req.body as UpdateOrganizationInput, getRequestMeta(req)));
}

export async function getSettings(req: Request, res: Response) {
  sendSuccess(res, await service.getSettings(getTenantAuth(req)));
}

export async function updateSettings(req: Request, res: Response) {
  sendSuccess(res, await service.updateSettings(getTenantAuth(req), req.body as UpdateOrganizationSettingsInput, getRequestMeta(req)));
}

export async function listMembers(req: Request, res: Response) {
  const { items, meta } = await service.listMembers(getTenantAuth(req), req.query as unknown as ListMembersQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}

export async function getMember(req: Request, res: Response) {
  sendSuccess(res, await service.getMember(getTenantAuth(req), membershipId(req)));
}

export async function updateMemberStatus(req: Request, res: Response) {
  sendSuccess(
    res,
    await service.updateMemberStatus(getTenantAuth(req), membershipId(req), req.body as UpdateMemberStatusInput, getRequestMeta(req)),
  );
}

export async function updateMemberRole(req: Request, res: Response) {
  sendSuccess(
    res,
    await service.updateMemberRole(getTenantAuth(req), membershipId(req), req.body as UpdateMemberRoleInput, getRequestMeta(req)),
  );
}

export async function listAuditLogs(req: Request, res: Response) {
  const { items, meta } = await listOrganizationAuditLogs(getTenantAuth(req), req.query as unknown as ListAuditLogsQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}
