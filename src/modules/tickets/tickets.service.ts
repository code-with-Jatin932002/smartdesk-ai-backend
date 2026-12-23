import { config } from '../../config/index.js';
import { prisma } from '../../config/prisma.js';
import type { Prisma, Ticket, TicketStatus } from '../../generated/prisma/client.js';
import { tenantDb } from '../../services/tenant-db.js';
import type { RequestMeta, TenantAuthContext } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import { addDays } from '../../utils/duration.js';
import { and, buildDateRangeFilter, buildOrderBy } from '../../utils/filtering.js';
import { paginate } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { recordAudit } from '../audit/audit.service.js';
import { normalizeSettings, type OrganizationSettings } from '../organizations/organization-settings.js';
import { TEAM_ELIGIBLE_ROLES } from '../rbac/permissions.js';
import {
  canAcceptTicket,
  canAssignTicket,
  canResolveTicket,
  canUpdateTicket,
  resolveTicketScope,
  ticketScopeToWhere,
} from '../rbac/ticket-access.policy.js';
import { enqueueAutoTriage } from '../ticket-ai/ticket-ai.service.js';
import { syncTicketEmbedding } from '../ticket-ai/ticket-similar.js';
import { addActivities, type ActivityInput } from './ticket-activity.js';
import { guardedTicketUpdate, loadVisibleTicket, teamIdsFor } from './ticket-access.js';
import { computeDueDates, resumeSla } from './ticket-sla.js';
import {
  RESOLVABLE_STATUSES,
  SLA_RUNNING_STATUSES,
  STAFF_STATUS_TRANSITIONS,
  formatTicketNumber,
  parseTicketNumber,
} from './tickets.constants.js';
import { ticketInclude, toTicketDto } from './tickets.mappers.js';
import type {
  AssignTicketInput,
  ChangeStatusInput,
  CreateTicketInput,
  ListTicketsQuery,
  ReopenTicketInput,
  ResolveTicketInput,
  UpdateTicketInput,
} from './tickets.schemas.js';

async function getSettings(organizationId: string) {
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { settings: true } });
  return normalizeSettings(org.settings);
}

async function reload(auth: TenantAuthContext, ticketId: string) {
  const t = await tenantDb(auth.organizationId).ticket.findFirstOrThrow({ where: { id: ticketId }, include: ticketInclude });
  return toTicketDto(t);
}

function audit(auth: TenantAuthContext, ticket: Ticket, meta: RequestMeta, action: Parameters<typeof recordAudit>[1]['action'], metadata: Prisma.InputJsonObject = {}) {
  return {
    action,
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    targetType: 'ticket',
    targetId: ticket.id,
    metadata: { ticketNumber: formatTicketNumber(ticket.number), ...metadata },
    meta,
  };
}

/** Status-change side effects shared by several endpoints (SLA pause/resume, timestamps). */
function statusChangeData(ticket: Ticket, to: TicketStatus, now: Date, settings: OrganizationSettings): Prisma.TicketUncheckedUpdateManyInput {
  return {
    status: to,
    ...(ticket.status === 'PENDING' && to !== 'PENDING' ? resumeSla(ticket, settings, now) : {}),
    ...(to === 'PENDING' && ticket.status !== 'PENDING' ? { slaPausedAt: now } : {}),
    ...(to === 'CLOSED' ? { closedAt: now } : {}),
  };
}

// ───────────────────────────── create / read ─────────────────────────────

export async function createTicket(auth: TenantAuthContext, input: CreateTicketInput) {
  const settings = await getSettings(auth.organizationId);
  const ticketId = await withTransaction(async (tx) => {
    // Row lock on the organization serialises number allocation -> gapless, unique per org.
    const { ticketSequence } = await tx.organization.update({
      where: { id: auth.organizationId },
      data: { ticketSequence: { increment: 1 } },
      select: { ticketSequence: true },
    });
    const now = new Date();
    const due = computeDueDates({ createdAt: now, slaStartedAt: now, pausedSeconds: 0, priority: input.priority, settings });
    const ticket = await tx.ticket.create({
      data: {
        organizationId: auth.organizationId,
        number: ticketSequence,
        subject: input.subject,
        description: input.description,
        category: input.category,
        priority: input.priority,
        requesterMembershipId: auth.membershipId,
        createdAt: now,
        slaStartedAt: now,
        lastActivityAt: now,
        ...due,
      },
    });
    await addActivities(tx, ticket, [{ type: 'CREATED', actorMembershipId: auth.membershipId, toValue: 'OPEN' }]);
    return ticket.id;
  });
  // AI triage runs in the background and only stores SUGGESTIONS (never applied automatically).
  await enqueueAutoTriage(auth.organizationId, ticketId, settings.ai.autoTriageEnabled);
  return reload(auth, ticketId);
}

export async function getTicket(auth: TenantAuthContext, ticketId: string) {
  await loadVisibleTicket(auth, ticketId);
  return reload(auth, ticketId);
}

export async function listTickets(auth: TenantAuthContext, q: ListTicketsQuery) {
  const db = tenantDb(auth.organizationId);
  const scope = resolveTicketScope(auth, await teamIdsFor(auth));
  const now = new Date();

  const resolveRef = (value: string | undefined, special: Record<string, unknown>) =>
    value === undefined ? undefined : value in special ? special[value] : value;

  const assignee = resolveRef(q.assignee, { me: auth.membershipId, none: null });
  const team = resolveRef(q.team, { none: null });
  const requester = resolveRef(q.requester, { me: auth.membershipId });
  const number = q.search ? parseTicketNumber(q.search) : null;
  const created = buildDateRangeFilter(q.from, q.to);

  const where = and(
    // Scope is ANDed with the filters, so filters can only ever narrow what the caller may see.
    ticketScopeToWhere(scope),
    q.status ? { status: { in: q.status } } : undefined,
    q.priority ? { priority: { in: q.priority } } : undefined,
    q.category ? { category: { in: q.category } } : undefined,
    assignee !== undefined ? { assigneeMembershipId: assignee } : undefined,
    team !== undefined ? { teamId: team } : undefined,
    requester !== undefined ? { requesterMembershipId: requester } : undefined,
    created ? { createdAt: created } : undefined,
    q.overdue ? { status: { in: [...SLA_RUNNING_STATUSES] }, dueAt: { lt: now } } : undefined,
    q.slaBreached
      ? {
          OR: [
            { status: { in: [...SLA_RUNNING_STATUSES] }, dueAt: { lt: now } },
            { firstResponseAt: null, status: { in: [...SLA_RUNNING_STATUSES] }, firstResponseDueAt: { lt: now } },
          ],
        }
      : undefined,
    q.search
      ? {
          OR: [
            ...(number !== null ? [{ number }] : []),
            { subject: { contains: q.search, mode: 'insensitive' } },
            { description: { contains: q.search, mode: 'insensitive' } },
          ],
        }
      : undefined,
  ) as Prisma.TicketWhereInput;

  const { items, meta } = await paginate(
    q,
    (page) =>
      db.ticket.findMany({
        where,
        include: ticketInclude,
        orderBy: [buildOrderBy(q.sortBy, q.sortOrder) as Prisma.TicketOrderByWithRelationInput, { number: 'desc' }],
        ...page,
      }),
    () => db.ticket.count({ where }),
  );
  return { items: items.map((t) => toTicketDto(t, now)), meta };
}

// ───────────────────────────── update ─────────────────────────────

export async function updateTicket(auth: TenantAuthContext, ticketId: string, input: UpdateTicketInput, meta: RequestMeta) {
  const { ticket } = await loadVisibleTicket(auth, ticketId);
  if (ticket.status === 'CLOSED') throw AppError.badRequest('Closed tickets cannot be edited');

  const isRequester = ticket.requesterMembershipId === auth.membershipId;
  const isStaffEditor = canUpdateTicket(auth, ticket);
  const requesterEditable = isRequester && ticket.status === 'OPEN' && ticket.assigneeMembershipId === null;

  const wantsContent = input.subject !== undefined || input.description !== undefined || input.category !== undefined;
  if (wantsContent && !isStaffEditor && !requesterEditable) {
    throw AppError.forbidden(isRequester ? 'Tickets can only be edited before an agent picks them up' : undefined);
  }
  if (input.priority !== undefined && !isStaffEditor) throw AppError.forbidden('Only support staff can change priority');
  if (input.dueAt !== undefined && !auth.permissions.has('tickets:update:all')) throw AppError.forbidden('Only IT admins can change the due date');

  const now = new Date();
  const data: Prisma.TicketUncheckedUpdateManyInput = {};
  const activities: ActivityInput[] = [];
  const actor = auth.membershipId;

  if (input.subject !== undefined && input.subject !== ticket.subject) data.subject = input.subject;
  if (input.description !== undefined && input.description !== ticket.description) data.description = input.description;
  if (data.subject !== undefined || data.description !== undefined) {
    activities.push({ type: 'UPDATED', actorMembershipId: actor, metadata: { fields: Object.keys(data) } });
  }
  if (input.category !== undefined && input.category !== ticket.category) {
    data.category = input.category;
    activities.push({ type: 'CATEGORY_CHANGED', actorMembershipId: actor, fromValue: ticket.category, toValue: input.category });
  }

  let priority = ticket.priority;
  if (input.priority !== undefined && input.priority !== ticket.priority) {
    priority = input.priority;
    data.priority = input.priority;
    activities.push({ type: 'PRIORITY_CHANGED', actorMembershipId: actor, fromValue: ticket.priority, toValue: input.priority });
  }

  let dueOverride: boolean | undefined;
  if (input.dueAt !== undefined) {
    if (input.dueAt === null) {
      dueOverride = false;
    } else {
      if (input.dueAt <= now) throw AppError.badRequest('dueAt must be in the future');
      dueOverride = true;
      data.dueAt = input.dueAt;
    }
    data.dueAtOverridden = dueOverride;
  }

  // Recompute SLA when priority changes, or when an override is removed.
  if (data.priority !== undefined || dueOverride === false) {
    const due = computeDueDates({
      createdAt: ticket.createdAt,
      slaStartedAt: ticket.slaStartedAt,
      pausedSeconds: ticket.slaPausedSeconds,
      priority,
      settings: await getSettings(auth.organizationId),
    });
    if (!ticket.firstResponseAt) data.firstResponseDueAt = due.firstResponseDueAt;
    if (!(dueOverride ?? ticket.dueAtOverridden)) data.dueAt = due.dueAt;
  }
  if (data.dueAt instanceof Date && data.dueAt.getTime() !== ticket.dueAt.getTime()) {
    activities.push({
      type: 'DUE_DATE_CHANGED',
      actorMembershipId: actor,
      fromValue: ticket.dueAt.toISOString(),
      toValue: data.dueAt.toISOString(),
    });
  }

  if (Object.keys(data).length === 0) return reload(auth, ticketId);

  await withTransaction(async (tx) => {
    await guardedTicketUpdate(tx, ticket, data);
    await addActivities(tx, ticket, activities);
    if (dueOverride !== undefined) {
      await recordAudit(tx, audit(auth, ticket, meta, 'ticket.due_date_changed', { dueAt: input.dueAt?.toISOString() ?? null }));
    }
  });
  return reload(auth, ticketId);
}

// ───────────────────────────── assignment ─────────────────────────────

export async function assignTicket(auth: TenantAuthContext, ticketId: string, input: AssignTicketInput, meta: RequestMeta) {
  const { ticket } = await loadVisibleTicket(auth, ticketId);
  if (!canAssignTicket(auth, ticket)) throw AppError.forbidden();
  if (ticket.status === 'CLOSED') throw AppError.badRequest('Closed tickets cannot be reassigned');

  const db = tenantDb(auth.organizationId);
  const nextTeamId = input.teamId !== undefined ? input.teamId : ticket.teamId;
  const nextAssignee = input.assigneeMembershipId !== undefined ? input.assigneeMembershipId : ticket.assigneeMembershipId;

  if (input.teamId) {
    // Foreign team ids are invisible through tenantDb.
    if (!(await db.team.findFirst({ where: { id: input.teamId } }))) throw AppError.badRequest('Unknown team');
  }
  if (input.assigneeMembershipId) {
    const assignee = await db.membership.findFirst({ where: { id: input.assigneeMembershipId } });
    if (!assignee) throw AppError.badRequest('Unknown assignee');
    if (assignee.status !== 'ACTIVE') throw AppError.badRequest('Assignee is deactivated');
    if (!TEAM_ELIGIBLE_ROLES.includes(assignee.role)) throw AppError.badRequest('Tickets can only be assigned to IT support agents or admins');
  }
  if (nextAssignee && nextTeamId && (input.assigneeMembershipId !== undefined || input.teamId !== undefined)) {
    const inTeam = await db.teamMember.findFirst({ where: { teamId: nextTeamId, membershipId: nextAssignee } });
    if (!inTeam) throw AppError.badRequest('The assignee is not a member of the selected team');
  }

  const data: Prisma.TicketUncheckedUpdateManyInput = {};
  const activities: ActivityInput[] = [];
  const actor = auth.membershipId;

  if (nextTeamId !== ticket.teamId) {
    data.teamId = nextTeamId;
    activities.push({ type: 'TEAM_CHANGED', actorMembershipId: actor, fromValue: ticket.teamId, toValue: nextTeamId });
  }
  if (nextAssignee !== ticket.assigneeMembershipId) {
    data.assigneeMembershipId = nextAssignee;
    activities.push(
      nextAssignee
        ? { type: 'ASSIGNED', actorMembershipId: actor, fromValue: ticket.assigneeMembershipId, toValue: nextAssignee }
        : { type: 'UNASSIGNED', actorMembershipId: actor, fromValue: ticket.assigneeMembershipId },
    );
    // Unassigning a ticket that was being worked on puts it back in the queue.
    if (!nextAssignee && ticket.status === 'IN_PROGRESS') {
      data.status = 'OPEN';
      activities.push({ type: 'STATUS_CHANGED', actorMembershipId: actor, fromValue: 'IN_PROGRESS', toValue: 'OPEN' });
    }
  }
  if (Object.keys(data).length === 0) return reload(auth, ticketId);

  await withTransaction(async (tx) => {
    await guardedTicketUpdate(tx, ticket, data);
    await addActivities(tx, ticket, activities);
    await recordAudit(
      tx,
      audit(auth, ticket, meta, 'ticket.assigned', {
        from: { assignee: ticket.assigneeMembershipId, team: ticket.teamId },
        to: { assignee: nextAssignee, team: nextTeamId },
      }),
    );
  });
  return reload(auth, ticketId);
}

/** An agent takes an unassigned ticket from their queue. Only one agent can win a race. */
export async function acceptTicket(auth: TenantAuthContext, ticketId: string) {
  const { ticket, teamIds } = await loadVisibleTicket(auth, ticketId);
  if (ticket.assigneeMembershipId === auth.membershipId) throw AppError.badRequest('You already own this ticket');
  if (ticket.assigneeMembershipId !== null) throw AppError.conflict('This ticket is already assigned');
  if (!canAcceptTicket(auth, ticket, teamIds)) throw AppError.forbidden();
  if (!['OPEN', 'REOPENED', 'PENDING'].includes(ticket.status)) throw AppError.badRequest(`A ${ticket.status} ticket cannot be accepted`);

  const now = new Date();
  await withTransaction(async (tx) => {
    const claimed = await tx.ticket.updateMany({
      where: { id: ticket.id, organizationId: auth.organizationId, assigneeMembershipId: null, updatedAt: ticket.updatedAt },
      data: { assigneeMembershipId: auth.membershipId, updatedAt: now, lastActivityAt: now, ...statusChangeData(ticket, 'IN_PROGRESS', now, await getSettings(auth.organizationId)) },
    });
    if (claimed.count !== 1) throw AppError.conflict('This ticket was just taken by someone else');
    await addActivities(tx, ticket, [
      { type: 'ACCEPTED', actorMembershipId: auth.membershipId, toValue: auth.membershipId },
      { type: 'STATUS_CHANGED', actorMembershipId: auth.membershipId, fromValue: ticket.status, toValue: 'IN_PROGRESS' },
    ]);
  });
  return reload(auth, ticketId);
}

// ───────────────────────────── lifecycle ─────────────────────────────

export async function changeStatus(auth: TenantAuthContext, ticketId: string, input: ChangeStatusInput, meta: RequestMeta) {
  const { ticket } = await loadVisibleTicket(auth, ticketId);
  const to = input.status;
  if (ticket.status === to) throw AppError.badRequest(`Ticket is already ${to}`);

  const isRequester = ticket.requesterMembershipId === auth.membershipId;
  const isAdmin = auth.permissions.has('tickets:update:all');

  if (to === 'CLOSED') {
    // Requester confirms a resolution; staff close resolved tickets; only admins close unresolved ones.
    const allowed =
      (ticket.status === 'RESOLVED' && (isRequester || canUpdateTicket(auth, ticket))) || (isAdmin && ticket.status !== 'CLOSED');
    if (!allowed) {
      throw canUpdateTicket(auth, ticket) || isRequester
        ? AppError.badRequest('Only resolved tickets can be closed')
        : AppError.forbidden();
    }
  } else {
    if (!canUpdateTicket(auth, ticket)) throw AppError.forbidden();
    if (!STAFF_STATUS_TRANSITIONS[ticket.status].includes(to)) {
      throw AppError.badRequest(`Cannot change status from ${ticket.status} to ${to}`);
    }
    if (to === 'IN_PROGRESS' && !ticket.assigneeMembershipId) throw AppError.badRequest('Assign the ticket before starting work');
  }

  const now = new Date();
  await withTransaction(async (tx) => {
    await guardedTicketUpdate(tx, ticket, statusChangeData(ticket, to, now, await getSettings(auth.organizationId)));
    await addActivities(tx, ticket, [
      {
        type: to === 'CLOSED' ? 'CLOSED' : 'STATUS_CHANGED',
        actorMembershipId: auth.membershipId,
        fromValue: ticket.status,
        toValue: to,
        ...(input.note ? { metadata: { note: input.note } } : {}),
      },
    ]);
    if (to === 'CLOSED') await recordAudit(tx, audit(auth, ticket, meta, 'ticket.closed', { from: ticket.status }));
  });
  return reload(auth, ticketId);
}

export async function resolveTicket(auth: TenantAuthContext, ticketId: string, input: ResolveTicketInput, meta: RequestMeta) {
  const { ticket } = await loadVisibleTicket(auth, ticketId);
  if (!canResolveTicket(auth, ticket)) throw AppError.forbidden('Only the assigned agent or an IT admin can resolve this ticket');
  if (!RESOLVABLE_STATUSES.includes(ticket.status)) throw AppError.badRequest(`A ${ticket.status} ticket cannot be resolved`);

  const now = new Date();
  await withTransaction(async (tx) => {
    await guardedTicketUpdate(tx, ticket, {
      ...statusChangeData(ticket, 'RESOLVED', now, await getSettings(auth.organizationId)),
      resolution: input.resolution,
      resolvedAt: now,
      resolvedByMembershipId: auth.membershipId,
      firstResponseAt: ticket.firstResponseAt ?? now,
    });
    await addActivities(tx, ticket, [
      { type: 'RESOLVED', actorMembershipId: auth.membershipId, fromValue: ticket.status, toValue: 'RESOLVED' },
    ]);
    await recordAudit(tx, audit(auth, ticket, meta, 'ticket.resolved'));
  });
  await syncTicketEmbedding(auth.organizationId, ticketId); // feeds "similar resolved tickets"
  return reload(auth, ticketId);
}

/**
 * Reopen rules:
 *  - Requester: RESOLVED tickets, within TICKET_REOPEN_WINDOW_DAYS of resolution, at most TICKET_MAX_REOPENS times.
 *  - Assigned agent: RESOLVED tickets.
 *  - IT admin: RESOLVED or CLOSED tickets, no window/limit.
 *  - CLOSED is final for everyone else (raise a new ticket).
 */
export async function reopenTicket(auth: TenantAuthContext, ticketId: string, input: ReopenTicketInput, meta: RequestMeta) {
  const { ticket } = await loadVisibleTicket(auth, ticketId);
  const isRequester = ticket.requesterMembershipId === auth.membershipId;
  const isAdmin = auth.permissions.has('tickets:update:all');
  const isStaffEditor = canUpdateTicket(auth, ticket);

  if (!isRequester && !isStaffEditor) throw AppError.forbidden();
  if (ticket.status === 'CLOSED' && !isAdmin) {
    throw AppError.badRequest('Closed tickets cannot be reopened. Please create a new ticket.');
  }
  if (ticket.status !== 'RESOLVED' && ticket.status !== 'CLOSED') throw AppError.badRequest('Only resolved tickets can be reopened');

  if (isRequester && !isStaffEditor) {
    const windowEnd = addDays(ticket.resolvedAt ?? ticket.updatedAt, config.tickets.reopenWindowDays);
    if (new Date() > windowEnd) {
      throw AppError.badRequest(`Tickets can only be reopened within ${config.tickets.reopenWindowDays} days of resolution`);
    }
    if (ticket.reopenCount >= config.tickets.maxReopens) {
      throw AppError.badRequest('This ticket has been reopened too many times. Please create a new ticket.');
    }
  }

  const now = new Date();
  const settings = await getSettings(auth.organizationId);
  const due = computeDueDates({ createdAt: ticket.createdAt, slaStartedAt: now, pausedSeconds: 0, priority: ticket.priority, settings });

  await withTransaction(async (tx) => {
    await guardedTicketUpdate(tx, ticket, {
      status: 'REOPENED',
      reopenCount: { increment: 1 },
      resolution: null,
      resolvedAt: null,
      resolvedByMembershipId: null,
      closedAt: null,
      slaPausedAt: null,
      slaPausedSeconds: 0,
      slaStartedAt: now,
      dueAt: due.dueAt,
      dueAtOverridden: false,
    });
    const comment = await tx.ticketComment.create({
      data: {
        organizationId: auth.organizationId,
        ticketId: ticket.id,
        authorMembershipId: auth.membershipId,
        body: `Reopened: ${input.reason}`,
      },
    });
    await addActivities(tx, ticket, [
      {
        type: 'REOPENED',
        actorMembershipId: auth.membershipId,
        fromValue: ticket.status,
        toValue: 'REOPENED',
        metadata: { reason: input.reason, previousResolution: ticket.resolution, commentId: comment.id },
      },
    ]);
    await recordAudit(tx, audit(auth, ticket, meta, 'ticket.reopened', { from: ticket.status, reopenCount: ticket.reopenCount + 1 }));
  });
  await syncTicketEmbedding(auth.organizationId, ticketId); // resolution no longer valid -> removed
  return reload(auth, ticketId);
}
