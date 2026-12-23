import type { Request, Response } from 'express';
import { sendSuccess } from '../../utils/api-response.js';
import { getAuth, getRequestMeta } from '../../utils/request.js';
import { listPlatformAuditLogs } from '../audit/audit.query.js';
import type { ListPlatformAuditLogsQuery } from '../audit/audit.schemas.js';
import type { ListOrganizationsQuery, ListUsersQuery } from './platform.schemas.js';
import * as service from './platform.service.js';
import { getPlatformSettings, updatePlatformSettings, type PlatformSettings } from './platform-settings.service.js';

export async function stats(_req: Request, res: Response) {
  sendSuccess(res, await service.getPlatformStats());
}

export async function listOrganizations(req: Request, res: Response) {
  const { items, meta } = await service.listOrganizations(req.query as unknown as ListOrganizationsQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}

export async function getOrganization(req: Request, res: Response) {
  sendSuccess(res, await service.getOrganization((req.params as { organizationId: string }).organizationId));
}

export async function setOrganizationStatus(req: Request, res: Response) {
  const { organizationId } = req.params as { organizationId: string };
  const { isActive } = req.body as { isActive: boolean };
  sendSuccess(res, await service.setOrganizationActive(getAuth(req).userId, organizationId, isActive, getRequestMeta(req)));
}

export async function listUsers(req: Request, res: Response) {
  const { items, meta } = await service.listUsers(req.query as unknown as ListUsersQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}

export async function getUser(req: Request, res: Response) {
  sendSuccess(res, await service.getUser((req.params as { userId: string }).userId));
}

export async function setUserStatus(req: Request, res: Response) {
  const { userId } = req.params as { userId: string };
  const { isActive } = req.body as { isActive: boolean };
  sendSuccess(res, await service.setUserActive(getAuth(req).userId, userId, isActive, getRequestMeta(req)));
}

export async function getSettings(_req: Request, res: Response) {
  sendSuccess(res, await getPlatformSettings());
}

export async function updateSettings(req: Request, res: Response) {
  sendSuccess(res, await updatePlatformSettings(getAuth(req).userId, req.body as Partial<PlatformSettings>, getRequestMeta(req)));
}

export async function listAuditLogs(req: Request, res: Response) {
  const { items, meta } = await listPlatformAuditLogs(req.query as unknown as ListPlatformAuditLogsQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}
