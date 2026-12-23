import type { Prisma } from '../../generated/prisma/client.js';
import { formatTicketNumber } from './tickets.constants.js';
import { slaInfo } from './ticket-sla.js';

const memberSummary = {
  select: { id: true, role: true, user: { select: { id: true, firstName: true, lastName: true, email: true } } },
} as const;

export const ticketInclude = {
  requester: memberSummary,
  assignee: memberSummary,
  resolvedBy: memberSummary,
  team: { select: { id: true, name: true } },
} as const satisfies Prisma.TicketInclude;

export type TicketWithRelations = Prisma.TicketGetPayload<{ include: typeof ticketInclude }>;

type MemberSummary = Prisma.MembershipGetPayload<typeof memberSummary>;

export function toMemberSummary(m: MemberSummary | null) {
  if (!m) return null;
  return {
    membershipId: m.id,
    userId: m.user.id,
    role: m.role,
    firstName: m.user.firstName,
    lastName: m.user.lastName,
    email: m.user.email,
  };
}

export function toTicketDto(t: TicketWithRelations, now = new Date()) {
  return {
    id: t.id,
    number: t.number,
    ticketNumber: formatTicketNumber(t.number),
    subject: t.subject,
    description: t.description,
    category: t.category,
    priority: t.priority,
    status: t.status,
    requester: toMemberSummary(t.requester),
    assignee: toMemberSummary(t.assignee),
    team: t.team,
    resolution: t.resolution,
    resolvedAt: t.resolvedAt,
    resolvedBy: toMemberSummary(t.resolvedBy),
    closedAt: t.closedAt,
    reopenCount: t.reopenCount,
    dueAt: t.dueAt,
    sla: slaInfo(t, now),
    lastActivityAt: t.lastActivityAt,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

export const commentInclude = {
  author: memberSummary,
  attachments: { where: { deletedAt: null }, orderBy: { createdAt: 'asc' } },
} as const satisfies Prisma.TicketCommentInclude;

export type CommentWithRelations = Prisma.TicketCommentGetPayload<{ include: typeof commentInclude }>;

export function toAttachmentDto(a: Prisma.TicketAttachmentGetPayload<object>) {
  return {
    id: a.id,
    fileName: a.fileName,
    mimeType: a.mimeType,
    sizeBytes: a.sizeBytes,
    sha256: a.sha256,
    isInternal: a.isInternal,
    commentId: a.commentId,
    uploadedByMembershipId: a.uploadedByMembershipId,
    createdAt: a.createdAt,
  };
}

export function toCommentDto(c: CommentWithRelations) {
  return {
    id: c.id,
    body: c.body,
    isInternal: c.isInternal,
    author: toMemberSummary(c.author),
    attachments: c.attachments.map(toAttachmentDto),
    createdAt: c.createdAt,
  };
}

export const activityInclude = { actor: memberSummary } as const satisfies Prisma.TicketActivityInclude;

export function toActivityDto(a: Prisma.TicketActivityGetPayload<{ include: typeof activityInclude }>) {
  return {
    id: a.id,
    type: a.type,
    actor: toMemberSummary(a.actor),
    fromValue: a.fromValue,
    toValue: a.toValue,
    metadata: a.metadata,
    isInternal: a.isInternal,
    createdAt: a.createdAt,
  };
}
