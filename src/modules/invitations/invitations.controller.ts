import type { Request, Response } from 'express';
import { sendCreated, sendSuccess } from '../../utils/api-response.js';
import { getRequestMeta, getTenantAuth } from '../../utils/request.js';
import { setRefreshCookie } from '../auth/auth.cookies.js';
import type { AcceptInvitationInput, CreateInvitationInput, ListInvitationsQuery } from './invitations.schemas.js';
import * as service from './invitations.service.js';

const invitationId = (req: Request) => (req.params as { invitationId: string }).invitationId;

export async function create(req: Request, res: Response) {
  sendCreated(res, await service.createInvitation(getTenantAuth(req), req.body as CreateInvitationInput, getRequestMeta(req)));
}

export async function list(req: Request, res: Response) {
  const { items, meta } = await service.listInvitations(getTenantAuth(req), req.query as unknown as ListInvitationsQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}

export async function revoke(req: Request, res: Response) {
  sendSuccess(res, await service.revokeInvitation(getTenantAuth(req), invitationId(req), getRequestMeta(req)));
}

export async function resend(req: Request, res: Response) {
  sendSuccess(res, await service.resendInvitation(getTenantAuth(req), invitationId(req), getRequestMeta(req)));
}

export async function preview(req: Request, res: Response) {
  sendSuccess(res, await service.previewInvitation((req.body as { token: string }).token));
}

export async function accept(req: Request, res: Response) {
  const result = await service.acceptInvitation(req.body as AcceptInvitationInput, getRequestMeta(req));
  setRefreshCookie(res, result.tokens.refreshToken, result.tokens.refreshExpiresAt);
  sendCreated(res, result.body);
}
