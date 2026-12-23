import { prisma } from '../../config/prisma.js';
import type { TenantAuthContext } from '../../types/auth.js';
import { loadVisibleTicket } from './ticket-access.js';

const ACTIVE_STATUSES = ['OPEN', 'IN_PROGRESS', 'PENDING', 'REOPENED'] as const;

/**
 * Assignment suggestions: eligible staff (the ticket's team, else all agents/admins) ranked by
 * current workload, then by recent experience with the ticket's category. Suggestions only –
 * assignment still goes through POST /tickets/:id/assign by an authorized user.
 */
export async function assignmentSuggestions(auth: TenantAuthContext, ticketId: string, limit = 5) {
  const { ticket } = await loadVisibleTicket(auth, ticketId);
  const orgId = auth.organizationId;
  const where = {
    organizationId: orgId,
    status: 'ACTIVE' as const,
    role: { in: ['IT_SUPPORT_AGENT' as const, 'IT_ADMIN' as const] },
    user: { isActive: true },
    ...(ticket.teamId ? { teamMembers: { some: { teamId: ticket.teamId } } } : {}),
  };
  const staff = await prisma.membership.findMany({ where, select: { id: true, role: true, user: { select: { firstName: true, lastName: true } } }, take: 200 });
  if (!staff.length) return { ticketId, teamId: ticket.teamId, suggestions: [] };
  const ids = staff.map((s) => s.id);
  const since = new Date(Date.now() - 90 * 86_400_000);
  const [load, experience] = await Promise.all([
    prisma.ticket.groupBy({ by: ['assigneeMembershipId'], where: { organizationId: orgId, assigneeMembershipId: { in: ids }, status: { in: [...ACTIVE_STATUSES] } }, _count: { _all: true } }),
    prisma.ticket.groupBy({ by: ['resolvedByMembershipId'], where: { organizationId: orgId, resolvedByMembershipId: { in: ids }, category: ticket.category, resolvedAt: { gte: since } }, _count: { _all: true } }),
  ]);
  const loadOf = new Map(load.map((l) => [l.assigneeMembershipId, l._count._all]));
  const expOf = new Map(experience.map((e) => [e.resolvedByMembershipId, e._count._all]));
  const suggestions = staff
    .map((s) => ({
      membershipId: s.id,
      name: `${s.user.firstName} ${s.user.lastName}`.trim(),
      role: s.role,
      activeTickets: loadOf.get(s.id) ?? 0,
      resolvedInCategory90d: expOf.get(s.id) ?? 0,
      isCurrentAssignee: s.id === ticket.assigneeMembershipId,
    }))
    .sort((a, b) => a.activeTickets - b.activeTickets || b.resolvedInCategory90d - a.resolvedInCategory90d || a.name.localeCompare(b.name))
    .slice(0, limit);
  return { ticketId, teamId: ticket.teamId, suggestions };
}
