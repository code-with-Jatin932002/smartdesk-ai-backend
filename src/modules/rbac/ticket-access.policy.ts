import { tenantDb } from '../../services/tenant-db.js';
import type { TenantAuthContext } from '../../types/auth.js';

/**
 * Ticket visibility & action rules, ready for the ticket module (Phase 4).
 * Pure functions: route guards check the permission, these check the specific ticket.
 *
 *   IT_ADMIN          -> every ticket in the organization
 *   IT_SUPPORT_AGENT  -> tickets assigned to them, tickets of their teams, tickets they raised,
 *                        and the general queue (unassigned tickets not routed to any team)
 *   EMPLOYEE          -> only tickets they raised
 */

export interface TicketAccessSubject {
  organizationId: string;
  requesterMembershipId: string;
  assigneeMembershipId: string | null;
  teamId: string | null;
}

export type TicketScope =
  | { kind: 'all' }
  | { kind: 'none' }
  | {
      kind: 'scoped';
      requesterMembershipId?: string;
      assigneeMembershipId?: string;
      teamIds?: string[];
      /** unassigned AND no team */
      unroutedQueue?: boolean;
    };

export function resolveTicketScope(auth: TenantAuthContext, teamIds: readonly string[]): TicketScope {
  const p = auth.permissions;
  if (p.has('tickets:read:all')) return { kind: 'all' };
  const scope: Extract<TicketScope, { kind: 'scoped' }> = { kind: 'scoped' };
  if (p.has('tickets:read:own')) scope.requesterMembershipId = auth.membershipId;
  if (p.has('tickets:read:assigned')) scope.assigneeMembershipId = auth.membershipId;
  if (p.has('tickets:read:team') && teamIds.length) scope.teamIds = [...teamIds];
  if (p.has('tickets:read:team') && p.has('tickets:accept')) scope.unroutedQueue = true;
  const empty = !scope.requesterMembershipId && !scope.assigneeMembershipId && !scope.teamIds && !scope.unroutedQueue;
  return empty ? { kind: 'none' } : scope;
}

/** Converts a scope into a Prisma `where` fragment (combine with the tenant filter, never replace it). */
export function ticketScopeToWhere(scope: TicketScope): Record<string, unknown> {
  if (scope.kind === 'all') return {};
  if (scope.kind === 'none') return { id: { in: [] } };
  const or: Record<string, unknown>[] = [];
  if (scope.requesterMembershipId) or.push({ requesterMembershipId: scope.requesterMembershipId });
  if (scope.assigneeMembershipId) or.push({ assigneeMembershipId: scope.assigneeMembershipId });
  if (scope.teamIds?.length) or.push({ teamId: { in: scope.teamIds } });
  if (scope.unroutedQueue) or.push({ assigneeMembershipId: null, teamId: null });
  return { OR: or };
}

function sameTenant(auth: TenantAuthContext, t: TicketAccessSubject) {
  return t.organizationId === auth.organizationId;
}

export function canViewTicket(auth: TenantAuthContext, t: TicketAccessSubject, teamIds: readonly string[]): boolean {
  if (!sameTenant(auth, t)) return false;
  const scope = resolveTicketScope(auth, teamIds);
  if (scope.kind === 'all') return true;
  if (scope.kind === 'none') return false;
  return (
    (scope.requesterMembershipId !== undefined && t.requesterMembershipId === scope.requesterMembershipId) ||
    (scope.assigneeMembershipId !== undefined && t.assigneeMembershipId === scope.assigneeMembershipId) ||
    (scope.teamIds !== undefined && t.teamId !== null && scope.teamIds.includes(t.teamId)) ||
    (scope.unroutedQueue === true && t.assigneeMembershipId === null && t.teamId === null)
  );
}

/** Public reply: requester on own ticket, or support staff on a ticket they can see. */
export function canReplyToTicket(auth: TenantAuthContext, t: TicketAccessSubject, teamIds: readonly string[]): boolean {
  if (!canViewTicket(auth, t, teamIds)) return false;
  if (t.requesterMembershipId === auth.membershipId && auth.permissions.has('tickets:reply:own')) return true;
  return auth.permissions.has('tickets:comment');
}

/** Internal notes are never visible to or writable by employees. */
export function canAddInternalNote(auth: TenantAuthContext, t: TicketAccessSubject, teamIds: readonly string[]): boolean {
  return auth.permissions.has('tickets:internal_note') && canViewTicket(auth, t, teamIds);
}

/** Agents can pick up unassigned tickets in their teams' queues (or unrouted tickets). */
export function canAcceptTicket(auth: TenantAuthContext, t: TicketAccessSubject, teamIds: readonly string[]): boolean {
  if (!sameTenant(auth, t) || !auth.permissions.has('tickets:accept') || t.assigneeMembershipId !== null) return false;
  return t.teamId === null || teamIds.includes(t.teamId) || auth.permissions.has('tickets:read:all');
}

export function canUpdateTicket(auth: TenantAuthContext, t: TicketAccessSubject): boolean {
  if (!sameTenant(auth, t)) return false;
  if (auth.permissions.has('tickets:update:all')) return true;
  return auth.permissions.has('tickets:update:assigned') && t.assigneeMembershipId === auth.membershipId;
}

export function canResolveTicket(auth: TenantAuthContext, t: TicketAccessSubject): boolean {
  return auth.permissions.has('tickets:resolve') && canUpdateTicket(auth, t);
}

export function canAssignTicket(auth: TenantAuthContext, t: TicketAccessSubject): boolean {
  return sameTenant(auth, t) && auth.permissions.has('tickets:assign');
}

/** Team ids of the caller (tenant-scoped). */
export async function getMyTeamIds(auth: TenantAuthContext): Promise<string[]> {
  const rows = await tenantDb(auth.organizationId).teamMember.findMany({
    where: { membershipId: auth.membershipId },
    select: { teamId: true },
  });
  return rows.map((r) => r.teamId);
}
