import type { TxClient } from '../../utils/transaction.js';
import { addActivities } from './ticket-activity.js';
import { ACTIVE_STATUSES } from './tickets.constants.js';

/**
 * Returns a member's unfinished tickets to the queue (e.g. when they are deactivated or
 * demoted to EMPLOYEE). IN_PROGRESS tickets go back to OPEN. Runs in the caller's transaction.
 */
export async function unassignActiveTickets(
  tx: TxClient,
  organizationId: string,
  membershipId: string,
  actorMembershipId: string | null,
  reason: string,
): Promise<number> {
  const tickets = await tx.ticket.findMany({
    where: { organizationId, assigneeMembershipId: membershipId, status: { in: [...ACTIVE_STATUSES] } },
    select: { id: true, organizationId: true, status: true },
  });
  if (!tickets.length) return 0;
  const now = new Date();
  const ids = tickets.map((t) => t.id);
  await tx.ticket.updateMany({
    where: { id: { in: ids }, organizationId, status: 'IN_PROGRESS' },
    data: { status: 'OPEN', assigneeMembershipId: null, updatedAt: now, lastActivityAt: now },
  });
  await tx.ticket.updateMany({
    where: { id: { in: ids }, organizationId, assigneeMembershipId: membershipId },
    data: { assigneeMembershipId: null, updatedAt: now, lastActivityAt: now },
  });
  for (const t of tickets) {
    await addActivities(tx, t, [
      { type: 'UNASSIGNED', actorMembershipId, fromValue: membershipId, metadata: { reason } },
      ...(t.status === 'IN_PROGRESS'
        ? [{ type: 'STATUS_CHANGED' as const, actorMembershipId, fromValue: 'IN_PROGRESS', toValue: 'OPEN', metadata: { reason } }]
        : []),
    ]);
  }
  return tickets.length;
}
