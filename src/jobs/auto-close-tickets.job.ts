import { config } from '../config/index.js';
import { logger } from '../config/logger.js';
import { prisma } from '../config/prisma.js';
import { addActivities } from '../modules/tickets/ticket-activity.js';
import { addDays } from '../utils/duration.js';
import { withTransaction } from '../utils/transaction.js';

/**
 * Closes tickets that stayed RESOLVED longer than the reopen window. After this the
 * requester can no longer reopen them (they raise a new ticket instead).
 */
export async function autoCloseResolvedTickets(now = new Date(), batchSize = 200): Promise<number> {
  const cutoff = addDays(now, -config.tickets.autoCloseDays);
  const due = await prisma.ticket.findMany({
    where: { status: 'RESOLVED', resolvedAt: { lt: cutoff } },
    select: { id: true, organizationId: true, updatedAt: true },
    take: batchSize,
  });
  let closed = 0;
  for (const t of due) {
    await withTransaction(async (tx) => {
      const res = await tx.ticket.updateMany({
        where: { id: t.id, organizationId: t.organizationId, status: 'RESOLVED', updatedAt: t.updatedAt },
        data: { status: 'CLOSED', closedAt: now, updatedAt: now },
      });
      if (res.count !== 1) return; // changed concurrently (e.g. reopened) – skip
      await addActivities(tx, t, [
        { type: 'CLOSED', actorMembershipId: null, fromValue: 'RESOLVED', toValue: 'CLOSED', metadata: { reason: 'auto_closed' } },
      ]);
      closed++;
    });
  }
  if (closed) logger.info({ closed }, 'auto-closed resolved tickets');
  return closed;
}
