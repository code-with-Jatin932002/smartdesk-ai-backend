import type { Prisma, TicketActivityType } from '../../generated/prisma/client.js';
import { onCommit, type TxClient } from '../../utils/transaction.js';

/** Listeners notified (after commit) that new ticket activity exists – e.g. the notification dispatcher. */
const listeners = new Set<() => void>();
export function onTicketActivity(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export interface ActivityInput {
  type: TicketActivityType;
  actorMembershipId: string | null;
  fromValue?: string | null;
  toValue?: string | null;
  metadata?: Prisma.InputJsonObject;
  isInternal?: boolean;
}

/** Appends ticket history inside the caller's transaction. */
export async function addActivities(tx: TxClient, ticket: { id: string; organizationId: string }, entries: ActivityInput[]) {
  if (!entries.length) return;
  await tx.ticketActivity.createMany({
    data: entries.map((e) => ({
      organizationId: ticket.organizationId,
      ticketId: ticket.id,
      actorMembershipId: e.actorMembershipId,
      type: e.type,
      fromValue: e.fromValue ?? null,
      toValue: e.toValue ?? null,
      metadata: e.metadata ?? {},
      isInternal: e.isInternal ?? false,
    })),
  });
  onCommit(tx, () => listeners.forEach((fn) => fn()));
}
