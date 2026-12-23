import type { Request, Response } from 'express';
import { aiStatus } from '../../services/ai/ai.registry.js';
import { sendCreated, sendMessage as sendOk, sendSuccess } from '../../utils/api-response.js';
import { getRequestMeta, getTenantAuth } from '../../utils/request.js';
import * as service from './chat.service.js';
import type { CreateTicketFromConversationInput, ListConversationsQuery, SendMessageInput, StartConversationInput, UsageQuery } from './chat.schemas.js';

const conversationId = (req: Request) => (req.params as { conversationId: string }).conversationId;

export async function list(req: Request, res: Response) {
  const { items, meta } = await service.listConversations(getTenantAuth(req), req.query as unknown as ListConversationsQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}
export async function start(req: Request, res: Response) {
  sendCreated(res, await service.startConversation(getTenantAuth(req), (req.body as StartConversationInput).message));
}
export async function get(req: Request, res: Response) {
  sendSuccess(res, await service.getConversation(getTenantAuth(req), conversationId(req)));
}
export async function send(req: Request, res: Response) {
  sendCreated(res, await service.sendMessage(getTenantAuth(req), conversationId(req), (req.body as SendMessageInput).content));
}
export async function rename(req: Request, res: Response) {
  sendSuccess(res, await service.renameConversation(getTenantAuth(req), conversationId(req), (req.body as { title: string }).title));
}
export async function resolve(req: Request, res: Response) {
  sendSuccess(res, await service.setConversationStatus(getTenantAuth(req), conversationId(req), 'RESOLVED'));
}
export async function close(req: Request, res: Response) {
  sendSuccess(res, await service.setConversationStatus(getTenantAuth(req), conversationId(req), 'CLOSED'));
}
export async function feedback(req: Request, res: Response) {
  const { messageId } = req.params as { messageId: string };
  await service.giveFeedback(getTenantAuth(req), conversationId(req), messageId, (req.body as { helpful: boolean }).helpful);
  sendOk(res, 'Thanks for your feedback');
}
export async function createTicket(req: Request, res: Response) {
  sendCreated(res, await service.createTicketFromConversation(getTenantAuth(req), conversationId(req), req.body as CreateTicketFromConversationInput, getRequestMeta(req)));
}

export async function usage(req: Request, res: Response) {
  const q = req.query as unknown as UsageQuery;
  sendSuccess(res, await service.usageSummary(getTenantAuth(req), q.from, q.to));
}
export function status(_req: Request, res: Response) {
  sendSuccess(res, aiStatus());
}
