import { prisma } from '../../config/prisma.js';
import type { TicketCategory, TicketPriority, TicketStatus } from '../../generated/prisma/enums.js';
import { AppError } from '../../utils/app-error.js';
import { contentHash } from '../kb/kb-text.js';
import { formatTicketNumber } from '../tickets/tickets.constants.js';

/** Bump when prompts or post-processing change: cached results then count as stale. */
export const PROMPT_VERSION = 1;

const MAX_DESCRIPTION = 6000;
const MAX_COMMENTS = 30;
const MAX_COMMENT = 1500;

export interface TicketContextComment {
  id: string;
  author: 'Requester' | 'IT staff' | 'Other employee';
  isInternal: boolean;
  body: string;
  createdAt: Date;
}

/**
 * Everything the AI may see about a ticket. Deliberately excludes personal data:
 * no names, emails or ids of people – only roles ("Requester", "IT staff").
 */
export interface TicketContext {
  id: string;
  organizationId: string;
  number: string;
  subject: string;
  description: string;
  category: TicketCategory;
  priority: TicketPriority;
  status: TicketStatus;
  resolution: string | null;
  reopenCount: number;
  assigned: boolean;
  slaBreached: boolean;
  comments: TicketContextComment[];
  /** Priority / category already set by a person (not the initial requester choice). */
  humanSetPriority: boolean;
  humanSetCategory: boolean;
}

export async function loadTicketContext(organizationId: string, ticketId: string): Promise<TicketContext> {
  const t = await prisma.ticket.findFirst({
    where: { id: ticketId, organizationId },
    include: {
      comments: {
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: MAX_COMMENTS,
        select: { id: true, body: true, isInternal: true, createdAt: true, authorMembershipId: true, author: { select: { role: true } } },
      },
    },
  });
  if (!t) throw AppError.notFound('Ticket not found');
  const humanChanges = await prisma.ticketActivity.groupBy({
    by: ['type'],
    where: { organizationId, ticketId, type: { in: ['PRIORITY_CHANGED', 'CATEGORY_CHANGED'] }, actorMembershipId: { not: null } },
    _count: { _all: true },
  });
  const now = Date.now();
  return {
    id: t.id,
    organizationId,
    number: formatTicketNumber(t.number),
    subject: t.subject,
    description: t.description.slice(0, MAX_DESCRIPTION),
    category: t.category,
    priority: t.priority,
    status: t.status,
    resolution: t.resolution,
    reopenCount: t.reopenCount,
    assigned: t.assigneeMembershipId !== null,
    slaBreached: !['RESOLVED', 'CLOSED'].includes(t.status) && !t.slaPausedAt && t.dueAt.getTime() < now,
    comments: t.comments.reverse().map((c) => ({
      id: c.id,
      author: c.authorMembershipId === t.requesterMembershipId ? 'Requester' : c.author.role === 'EMPLOYEE' ? 'Other employee' : 'IT staff',
      isInternal: c.isInternal,
      body: c.body.slice(0, MAX_COMMENT),
      createdAt: c.createdAt,
    })),
    humanSetPriority: humanChanges.some((g) => g.type === 'PRIORITY_CHANGED'),
    humanSetCategory: humanChanges.some((g) => g.type === 'CATEGORY_CHANGED'),
  };
}

/** Plain text of everything the requester/staff wrote (used to verify quoted evidence). */
export function ticketText(ctx: TicketContext): string {
  return [ctx.subject, ctx.description, ...ctx.comments.map((c) => c.body)].join('\n');
}

export const triageFingerprint = (ctx: TicketContext, model: string) => contentHash(['TRIAGE', PROMPT_VERSION, model, ctx.subject, ctx.description]);

const conversationParts = (ctx: TicketContext) => ctx.comments.flatMap((c) => [c.id, c.isInternal ? 'i' : 'p', c.body]);

export const summaryFingerprint = (ctx: TicketContext, model: string) =>
  contentHash(['SUMMARY', PROMPT_VERSION, model, ctx.subject, ctx.description, ctx.status, ctx.priority, ctx.category, ctx.resolution ?? '', ctx.reopenCount, ...conversationParts(ctx)]);

/** Resolution advice also depends on the knowledge base, resolved tickets and who is asking (visibility). */
export async function resolutionFingerprint(ctx: TicketContext, model: string, scopeKey: string): Promise<string> {
  const [kb, resolved] = await Promise.all([
    prisma.kbArticle.aggregate({ where: { organizationId: ctx.organizationId, status: 'PUBLISHED', indexStatus: 'INDEXED' }, _max: { indexedAt: true, updatedAt: true }, _count: { _all: true } }),
    prisma.ticketEmbedding.aggregate({ where: { organizationId: ctx.organizationId }, _max: { updatedAt: true }, _count: { _all: true } }),
  ]);
  return contentHash([
    'RESOLUTION',
    PROMPT_VERSION,
    model,
    scopeKey,
    ctx.subject,
    ctx.description,
    ctx.status,
    ctx.priority,
    ctx.category,
    ctx.resolution ?? '',
    ctx.reopenCount,
    ctx.assigned ? 1 : 0,
    ...conversationParts(ctx),
    kb._count._all,
    kb._max.indexedAt?.toISOString() ?? '',
    kb._max.updatedAt?.toISOString() ?? '',
    resolved._count._all,
    resolved._max.updatedAt?.toISOString() ?? '',
  ]);
}
