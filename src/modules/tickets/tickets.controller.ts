import type { Request, Response } from 'express';
import { sendCreated, sendMessage, sendSuccess } from '../../utils/api-response.js';
import { getRequestMeta, getTenantAuth } from '../../utils/request.js';
import * as assignment from './ticket-assignment.js';
import * as attachments from './ticket-attachments.service.js';
import * as comments from './ticket-comments.service.js';
import * as service from './tickets.service.js';
import {
  uploadAttachmentFieldsSchema,
  type AssignTicketInput,
  type ChangeStatusInput,
  type CreateCommentInput,
  type CreateTicketInput,
  type ListSubResourceQuery,
  type ListTicketsQuery,
  type ReopenTicketInput,
  type ResolveTicketInput,
  type UpdateTicketInput,
} from './tickets.schemas.js';

const ticketId = (req: Request) => (req.params as { ticketId: string }).ticketId;
const attachmentId = (req: Request) => (req.params as { attachmentId: string }).attachmentId;

export async function create(req: Request, res: Response) {
  sendCreated(res, await service.createTicket(getTenantAuth(req), req.body as CreateTicketInput));
}

export async function list(req: Request, res: Response) {
  const { items, meta } = await service.listTickets(getTenantAuth(req), req.query as unknown as ListTicketsQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}

export async function get(req: Request, res: Response) {
  sendSuccess(res, await service.getTicket(getTenantAuth(req), ticketId(req)));
}

export async function update(req: Request, res: Response) {
  sendSuccess(res, await service.updateTicket(getTenantAuth(req), ticketId(req), req.body as UpdateTicketInput, getRequestMeta(req)));
}

export async function assign(req: Request, res: Response) {
  sendSuccess(res, await service.assignTicket(getTenantAuth(req), ticketId(req), req.body as AssignTicketInput, getRequestMeta(req)));
}

export async function accept(req: Request, res: Response) {
  sendSuccess(res, await service.acceptTicket(getTenantAuth(req), ticketId(req)));
}

export async function changeStatus(req: Request, res: Response) {
  sendSuccess(res, await service.changeStatus(getTenantAuth(req), ticketId(req), req.body as ChangeStatusInput, getRequestMeta(req)));
}

export async function resolve(req: Request, res: Response) {
  sendSuccess(res, await service.resolveTicket(getTenantAuth(req), ticketId(req), req.body as ResolveTicketInput, getRequestMeta(req)));
}

export async function reopen(req: Request, res: Response) {
  sendSuccess(res, await service.reopenTicket(getTenantAuth(req), ticketId(req), req.body as ReopenTicketInput, getRequestMeta(req)));
}

export async function listComments(req: Request, res: Response) {
  const { items, meta } = await comments.listComments(getTenantAuth(req), ticketId(req), req.query as unknown as ListSubResourceQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}

export async function addComment(req: Request, res: Response) {
  sendCreated(res, await comments.addComment(getTenantAuth(req), ticketId(req), req.body as CreateCommentInput));
}

export async function listActivities(req: Request, res: Response) {
  const { items, meta } = await comments.listActivities(getTenantAuth(req), ticketId(req), req.query as unknown as ListSubResourceQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}

export async function listAttachments(req: Request, res: Response) {
  sendSuccess(res, await attachments.listAttachments(getTenantAuth(req), ticketId(req)));
}

export async function uploadAttachments(req: Request, res: Response) {
  const fields = uploadAttachmentFieldsSchema.parse(req.body ?? {});
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  sendCreated(res, await attachments.uploadAttachments(getTenantAuth(req), ticketId(req), files, fields));
}

export async function downloadAttachment(req: Request, res: Response) {
  const { attachment, stream } = await attachments.openAttachment(getTenantAuth(req), ticketId(req), attachmentId(req));
  res.setHeader('Content-Type', attachment.mimeType);
  res.setHeader('Content-Length', String(attachment.sizeBytes));
  // Always download, never render inline: an uploaded file can never execute in our origin.
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(attachment.fileName)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  await new Promise<void>((resolve, reject) => {
    stream.on('error', reject);
    res.on('finish', resolve);
    stream.pipe(res);
  });
}

export async function deleteAttachment(req: Request, res: Response) {
  await attachments.deleteAttachment(getTenantAuth(req), ticketId(req), attachmentId(req), getRequestMeta(req));
  sendMessage(res, 'Attachment deleted');
}

export async function assignmentSuggestions(req: Request, res: Response) {
  sendSuccess(res, await assignment.assignmentSuggestions(getTenantAuth(req), ticketId(req)));
}
