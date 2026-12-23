import { tenantDb } from '../../services/tenant-db.js';
import type { TenantAuthContext } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import { paginate } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { normalizeSettings } from '../organizations/organization-settings.js';
import { canAddInternalNote, canReplyToTicket } from '../rbac/ticket-access.policy.js';
import { addActivities, type ActivityInput } from './ticket-activity.js';
import { guardedTicketUpdate, loadVisibleTicket } from './ticket-access.js';
import { resumeSla } from './ticket-sla.js';
import { activityInclude, commentInclude, toActivityDto, toCommentDto } from './tickets.mappers.js';
import type { CreateCommentInput, ListSubResourceQuery } from './tickets.schemas.js';

/** Internal notes (and internal activity) are only visible to staff who could write them. */
export async function listComments(auth: TenantAuthContext, ticketId: string, q: ListSubResourceQuery) {
  const { ticket, teamIds } = await loadVisibleTicket(auth, ticketId);
  const includeInternal = canAddInternalNote(auth, ticket, teamIds);
  const db = tenantDb(auth.organizationId);
  const where = { ticketId, ...(includeInternal ? {} : { isInternal: false }) };
  const { items, meta } = await paginate(
    q,
    (page) =>
      db.ticketComment.findMany({
        where,
        include: {
          ...commentInclude,
          attachments: { where: { deletedAt: null, ...(includeInternal ? {} : { isInternal: false }) }, orderBy: { createdAt: 'asc' } },
        },
        orderBy: { createdAt: 'asc' },
        ...page,
      }),
    () => db.ticketComment.count({ where }),
  );
  return { items: items.map(toCommentDto), meta };
}

export async function addComment(auth: TenantAuthContext, ticketId: string, input: CreateCommentInput) {
  const { ticket, teamIds } = await loadVisibleTicket(auth, ticketId);
  const isRequester = ticket.requesterMembershipId === auth.membershipId;

  if (input.isInternal) {
    if (!canAddInternalNote(auth, ticket, teamIds)) throw AppError.forbidden('Only support staff can add internal notes');
  } else if (!canReplyToTicket(auth, ticket, teamIds)) {
    throw AppError.forbidden();
  }
  if (ticket.status === 'CLOSED') throw AppError.badRequest('This ticket is closed. Please create a new ticket.');
  if (ticket.status === 'RESOLVED' && isRequester && !input.isInternal && !auth.permissions.has('tickets:comment')) {
    throw AppError.badRequest('This ticket is resolved. Reopen it to continue the conversation.');
  }

  const now = new Date();
  const commentId = await withTransaction(async (tx) => {
    const comment = await tx.ticketComment.create({
      data: {
        organizationId: auth.organizationId,
        ticketId: ticket.id,
        authorMembershipId: auth.membershipId,
        body: input.body,
        isInternal: input.isInternal,
      },
    });

    const activities: ActivityInput[] = [
      {
        type: input.isInternal ? 'INTERNAL_NOTE_ADDED' : 'COMMENT_ADDED',
        actorMembershipId: auth.membershipId,
        metadata: { commentId: comment.id },
        isInternal: input.isInternal,
      },
    ];
    const update: Parameters<typeof guardedTicketUpdate>[2] = {};

    // First public response from support staff satisfies the first-response SLA.
    if (!input.isInternal && !isRequester && !ticket.firstResponseAt) update.firstResponseAt = now;

    // Requester answering a PENDING ticket hands it back to support.
    if (!input.isInternal && isRequester && ticket.status === 'PENDING') {
      const to = ticket.assigneeMembershipId ? 'IN_PROGRESS' : 'OPEN';
      const org = await tx.organization.findUniqueOrThrow({ where: { id: auth.organizationId }, select: { settings: true } });
      Object.assign(update, { status: to, ...resumeSla(ticket, normalizeSettings(org.settings), now) });
      activities.push({ type: 'STATUS_CHANGED', actorMembershipId: auth.membershipId, fromValue: 'PENDING', toValue: to, metadata: { reason: 'requester_replied' } });
    }

    if (Object.keys(update).length) {
      await guardedTicketUpdate(tx, ticket, update);
    } else {
      await tx.ticket.updateMany({ where: { id: ticket.id, organizationId: auth.organizationId }, data: { lastActivityAt: now } });
    }
    await addActivities(tx, ticket, activities);
    return comment.id;
  });

  const created = await tenantDb(auth.organizationId).ticketComment.findFirstOrThrow({ where: { id: commentId }, include: commentInclude });
  return toCommentDto(created);
}

export async function listActivities(auth: TenantAuthContext, ticketId: string, q: ListSubResourceQuery) {
  const { ticket, teamIds } = await loadVisibleTicket(auth, ticketId);
  const includeInternal = canAddInternalNote(auth, ticket, teamIds);
  const db = tenantDb(auth.organizationId);
  const where = { ticketId, ...(includeInternal ? {} : { isInternal: false }) };
  const { items, meta } = await paginate(
    q,
    (page) => db.ticketActivity.findMany({ where, include: activityInclude, orderBy: { createdAt: 'asc' }, ...page }),
    () => db.ticketActivity.count({ where }),
  );
  return { items: items.map(toActivityDto), meta };
}
