import type { Ticket } from '../../generated/prisma/client.js';
import { tenantDb } from '../../services/tenant-db.js';
import type { TenantAuthContext } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import type { TxClient } from '../../utils/transaction.js';
import { canViewTicket, getMyTeamIds } from '../rbac/ticket-access.policy.js';

export interface TicketAccess {
  ticket: Ticket;
  teamIds: string[];
}

/** Team ids are only needed for roles with team-scoped ticket access. */
export async function teamIdsFor(auth: TenantAuthContext): Promise<string[]> {
  return auth.permissions.has('tickets:read:team') || auth.permissions.has('tickets:accept') ? getMyTeamIds(auth) : [];
}

/**
 * Loads a ticket the caller is allowed to SEE. Tickets in other organizations and
 * tickets outside the caller's scope are indistinguishable from missing ones (404),
 * so ticket ids cannot be probed. Action-level checks (403) happen afterwards.
 */
export async function loadVisibleTicket(auth: TenantAuthContext, ticketId: string): Promise<TicketAccess> {
  const ticket = await tenantDb(auth.organizationId).ticket.findFirst({ where: { id: ticketId } });
  if (!ticket) throw AppError.notFound('Ticket not found');
  const teamIds = await teamIdsFor(auth);
  if (!canViewTicket(auth, ticket, teamIds)) throw AppError.notFound('Ticket not found');
  return { ticket, teamIds };
}

/**
 * Optimistic concurrency: the update only applies if nobody changed the ticket since it
 * was read. Prevents lost updates such as two agents accepting the same ticket.
 */
export async function guardedTicketUpdate(
  tx: TxClient,
  ticket: Ticket,
  data: Parameters<TxClient['ticket']['updateMany']>[0]['data'],
): Promise<void> {
  const now = new Date();
  const result = await tx.ticket.updateMany({
    where: { id: ticket.id, organizationId: ticket.organizationId, updatedAt: ticket.updatedAt },
    data: { ...data, updatedAt: now, lastActivityAt: now },
  });
  if (result.count !== 1) throw AppError.conflict('This ticket was changed by someone else. Refresh and try again.');
}
