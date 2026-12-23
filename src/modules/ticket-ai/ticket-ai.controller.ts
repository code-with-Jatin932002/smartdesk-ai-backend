import type { Request, Response } from 'express';
import { sendCreated, sendSuccess } from '../../utils/api-response.js';
import { getRequestMeta, getTenantAuth } from '../../utils/request.js';
import * as service from './ticket-ai.service.js';
import { enqueueResolvedTicketBackfill } from './ticket-similar.js';
import type { ApproveReplyInput, DecisionInput } from './ticket-ai.schemas.js';

const params = (req: Request) => req.params as { ticketId: string; insightId?: string };
const force = (req: Request) => Boolean((req.body as { force?: boolean }).force);

export async function list(req: Request, res: Response) {
  sendSuccess(res, await service.listInsights(getTenantAuth(req), params(req).ticketId));
}
export async function triage(req: Request, res: Response) {
  sendSuccess(res, await service.triage(getTenantAuth(req), params(req).ticketId, force(req)));
}
export async function summary(req: Request, res: Response) {
  sendSuccess(res, await service.summarize(getTenantAuth(req), params(req).ticketId, force(req)));
}
export async function resolution(req: Request, res: Response) {
  sendSuccess(res, await service.resolutionAssist(getTenantAuth(req), params(req).ticketId, force(req)));
}
export async function similar(req: Request, res: Response) {
  sendSuccess(res, await service.similarTickets(getTenantAuth(req), params(req).ticketId));
}
export async function decide(req: Request, res: Response) {
  const { ticketId, insightId } = params(req);
  sendSuccess(res, await service.decide(getTenantAuth(req), ticketId, insightId!, req.body as DecisionInput, getRequestMeta(req)));
}
export async function approveReply(req: Request, res: Response) {
  sendCreated(res, await service.approveReply(getTenantAuth(req), params(req).ticketId, req.body as ApproveReplyInput, getRequestMeta(req)));
}
export async function backfill(req: Request, res: Response) {
  sendSuccess(res, { queued: await enqueueResolvedTicketBackfill(getTenantAuth(req).organizationId) }, 202);
}
