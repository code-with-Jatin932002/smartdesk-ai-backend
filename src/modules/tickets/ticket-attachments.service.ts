import type { ReadStream } from 'node:fs';
import { logger } from '../../config/logger.js';
import type { TicketAttachment } from '../../generated/prisma/client.js';
import { validateUpload, type ValidatedFile } from '../../services/storage/file-validation.js';
import { storage } from '../../services/storage/storage.service.js';
import { tenantDb } from '../../services/tenant-db.js';
import type { RequestMeta, TenantAuthContext } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import { withTransaction } from '../../utils/transaction.js';
import { recordAudit } from '../audit/audit.service.js';
import { canAddInternalNote, canReplyToTicket } from '../rbac/ticket-access.policy.js';
import { addActivities } from './ticket-activity.js';
import { loadVisibleTicket } from './ticket-access.js';
import { formatTicketNumber } from './tickets.constants.js';
import { toAttachmentDto } from './tickets.mappers.js';
import type { UploadAttachmentFields } from './tickets.schemas.js';

export interface IncomingFile {
  originalname: string;
  buffer: Buffer;
}

export async function uploadAttachments(
  auth: TenantAuthContext,
  ticketId: string,
  files: IncomingFile[],
  fields: UploadAttachmentFields,
) {
  if (!files.length) throw AppError.badRequest('Attach at least one file in the "files" field');
  const { ticket, teamIds } = await loadVisibleTicket(auth, ticketId);
  if (ticket.status === 'CLOSED') throw AppError.badRequest('Files cannot be added to a closed ticket');

  const db = tenantDb(auth.organizationId);
  let isInternal = fields.isInternal ?? false;
  if (fields.commentId) {
    const comment = await db.ticketComment.findFirst({ where: { id: fields.commentId, ticketId } });
    if (!comment) throw AppError.badRequest('Unknown comment');
    if (comment.authorMembershipId !== auth.membershipId) throw AppError.forbidden('You can only attach files to your own comments');
    isInternal = comment.isInternal; // an attachment is never more visible than its comment
  }
  if (isInternal ? !canAddInternalNote(auth, ticket, teamIds) : !canReplyToTicket(auth, ticket, teamIds)) {
    throw AppError.forbidden();
  }

  // Validate everything before writing anything.
  const validated: (ValidatedFile & { buffer: Buffer })[] = [];
  for (const f of files) validated.push({ ...(await validateUpload(f.originalname, f.buffer)), buffer: f.buffer });

  const keys: string[] = [];
  try {
    for (const v of validated) keys.push(await storage.put(auth.organizationId, v.buffer));
    const created = await withTransaction(async (tx) => {
      const rows: TicketAttachment[] = [];
      for (const [i, v] of validated.entries()) {
        rows.push(
          await tx.ticketAttachment.create({
            data: {
              organizationId: auth.organizationId,
              ticketId,
              commentId: fields.commentId ?? null,
              uploadedByMembershipId: auth.membershipId,
              fileName: v.fileName,
              storageKey: keys[i]!,
              mimeType: v.mimeType,
              sizeBytes: v.sizeBytes,
              sha256: v.sha256,
              isInternal,
            },
          }),
        );
      }
      await tx.ticket.updateMany({ where: { id: ticketId, organizationId: auth.organizationId }, data: { lastActivityAt: new Date() } });
      await addActivities(
        tx,
        ticket,
        rows.map((r) => ({
          type: 'ATTACHMENT_ADDED' as const,
          actorMembershipId: auth.membershipId,
          toValue: r.fileName.slice(0, 120),
          metadata: { attachmentId: r.id },
          isInternal,
        })),
      );
      return rows;
    });
    return created.map(toAttachmentDto);
  } catch (err) {
    // Never leave orphaned files behind.
    await Promise.allSettled(keys.map((k) => storage.remove(k)));
    throw err;
  }
}

export async function listAttachments(auth: TenantAuthContext, ticketId: string) {
  const { ticket, teamIds } = await loadVisibleTicket(auth, ticketId);
  const includeInternal = canAddInternalNote(auth, ticket, teamIds);
  const rows = await tenantDb(auth.organizationId).ticketAttachment.findMany({
    where: { ticketId, deletedAt: null, ...(includeInternal ? {} : { isInternal: false }) },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map(toAttachmentDto);
}

/** Every lookup is scoped to the visible ticket; internal files are hidden from requesters (404). */
async function loadAttachment(auth: TenantAuthContext, ticketId: string, attachmentId: string) {
  const { ticket, teamIds } = await loadVisibleTicket(auth, ticketId);
  const attachment = await tenantDb(auth.organizationId).ticketAttachment.findFirst({
    where: { id: attachmentId, ticketId, deletedAt: null },
  });
  if (!attachment || (attachment.isInternal && !canAddInternalNote(auth, ticket, teamIds))) {
    throw AppError.notFound('Attachment not found');
  }
  return { ticket, teamIds, attachment };
}

export async function openAttachment(
  auth: TenantAuthContext,
  ticketId: string,
  attachmentId: string,
): Promise<{ attachment: TicketAttachment; stream: ReadStream }> {
  const { attachment } = await loadAttachment(auth, ticketId, attachmentId);
  return { attachment, stream: storage.read(attachment.storageKey) };
}

export async function deleteAttachment(auth: TenantAuthContext, ticketId: string, attachmentId: string, meta: RequestMeta) {
  const { ticket, attachment } = await loadAttachment(auth, ticketId, attachmentId);
  const isUploader = attachment.uploadedByMembershipId === auth.membershipId;
  if (!isUploader && !auth.permissions.has('tickets:update:all')) throw AppError.forbidden('You can only delete your own files');
  if (ticket.status === 'CLOSED') throw AppError.badRequest('Files cannot be removed from a closed ticket');

  await withTransaction(async (tx) => {
    const res = await tx.ticketAttachment.updateMany({
      where: { id: attachment.id, organizationId: auth.organizationId, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    if (res.count !== 1) throw AppError.notFound('Attachment not found');
    await addActivities(tx, ticket, [
      {
        type: 'ATTACHMENT_REMOVED',
        actorMembershipId: auth.membershipId,
        fromValue: attachment.fileName.slice(0, 120),
        metadata: { attachmentId: attachment.id },
        isInternal: attachment.isInternal,
      },
    ]);
    await recordAudit(tx, {
      action: 'ticket.attachment_deleted',
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      targetType: 'ticket_attachment',
      targetId: attachment.id,
      metadata: { ticketNumber: formatTicketNumber(ticket.number), fileName: attachment.fileName },
      meta,
    });
  });
  // Bytes are removed after the DB commit; the row stays (soft-deleted) for history.
  storage.remove(attachment.storageKey).catch((err: unknown) => logger.error({ err }, 'failed to remove attachment file'));
}
