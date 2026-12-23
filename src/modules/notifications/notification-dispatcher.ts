import { config } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { Prisma, type Notification, type TicketActivity } from '../../generated/prisma/client.js';
import { createTaskQueue, usesDurableQueue, type TaskQueue } from '../../jobs/task-queue.js';
import { emitTicketActivity } from '../../realtime/socket.js';
import { table } from '../kb/kb-vector-store.js';
import { onTicketActivity } from '../tickets/ticket-activity.js';
import { formatTicketNumber } from '../tickets/tickets.constants.js';
import { deliver, storeNotifications, type NotificationDraft } from './notifications.service.js';

/**
 * Transactional outbox: ticket_activities rows are written in the same transaction as the
 * change; this dispatcher turns unprocessed rows into notifications. Rows are claimed with
 * FOR UPDATE SKIP LOCKED (safe with several instances) and marked processed in the same
 * transaction as the notifications they produce, so a crash re-processes instead of losing
 * them, and the (recipient, dedupeKey) unique key prevents duplicates.
 */
const BATCH = 200;

type TicketCtx = {
  id: string;
  organizationId: string;
  number: number;
  subject: string;
  requesterMembershipId: string;
  assigneeMembershipId: string | null;
  teamId: string | null;
};

const STATUS_LABEL: Record<string, string> = { OPEN: 'Open', IN_PROGRESS: 'In progress', PENDING: 'Waiting for your reply', RESOLVED: 'Resolved', CLOSED: 'Closed' };

async function staffForTicket(t: TicketCtx): Promise<string[]> {
  if (t.teamId) {
    const members = await prisma.teamMember.findMany({
      where: { organizationId: t.organizationId, teamId: t.teamId, membership: { status: 'ACTIVE', role: { in: ['IT_ADMIN', 'IT_SUPPORT_AGENT'] } } },
      select: { membershipId: true },
    });
    if (members.length) return members.map((m) => m.membershipId);
  }
  return adminsOf(t.organizationId);
}

export async function adminsOf(organizationId: string): Promise<string[]> {
  const admins = await prisma.membership.findMany({ where: { organizationId, status: 'ACTIVE', role: 'IT_ADMIN' }, select: { id: true } });
  return admins.map((a) => a.id);
}

async function actorName(a: TicketActivity): Promise<string> {
  if (!a.actorMembershipId) return 'SmartDesk';
  const m = await prisma.membership.findFirst({ where: { id: a.actorMembershipId, organizationId: a.organizationId }, select: { user: { select: { firstName: true, lastName: true } } } });
  return m ? `${m.user.firstName} ${m.user.lastName}`.trim() : 'Someone';
}

/** Recipients + text for one activity. The actor is never notified about their own action. */
export async function draftsForActivity(a: TicketActivity, t: TicketCtx): Promise<NotificationDraft[]> {
  const ref = `${formatTicketNumber(t.number)}: ${t.subject}`;
  const out: NotificationDraft[] = [];
  const add = (recipients: (string | null)[], type: NotificationDraft['type'], title: string, body: string, opts: { includeActor?: boolean } = {}) => {
    for (const r of new Set(recipients)) {
      if (!r || (!opts.includeActor && r === a.actorMembershipId)) continue;
      out.push({ organizationId: t.organizationId, recipientMembershipId: r, type, title, body, ticketId: t.id, data: { activityId: a.id, activityType: a.type }, dedupeKey: `activity:${a.id}:${type}` });
    }
  };
  const who = () => actorName(a);

  switch (a.type) {
    case 'CREATED':
      add([t.requesterMembershipId], 'TICKET_CREATED', `We received your ticket ${formatTicketNumber(t.number)}`, `${t.subject}\n\nOur IT team will get back to you. You'll be notified about every update.`, { includeActor: true });
      add((await staffForTicket(t)).filter((m) => m !== t.requesterMembershipId), 'TICKET_CREATED', `New ticket ${ref}`, `${await who()} created a new ticket.`);
      break;
    case 'ASSIGNED':
    case 'ACCEPTED':
      if (a.toValue) add([a.toValue], 'TICKET_ASSIGNED', `Assigned to you: ${ref}`, `${await who()} assigned this ticket to you.`);
      add([t.requesterMembershipId], 'TICKET_ASSIGNED', `Your ticket is being handled: ${formatTicketNumber(t.number)}`, `An IT support agent has been assigned to "${t.subject}".`);
      break;
    case 'TEAM_CHANGED':
      if (a.toValue && !t.assigneeMembershipId) {
        add(await staffForTicket({ ...t, teamId: a.toValue }), 'TICKET_ASSIGNED', `Assigned to your team: ${ref}`, `${await who()} routed this ticket to your team.`);
      }
      break;
    case 'STATUS_CHANGED':
      if (a.toValue === 'RESOLVED' || a.toValue === 'CLOSED') break; // covered by RESOLVED/CLOSED entries
      add([t.requesterMembershipId], 'TICKET_STATUS_CHANGED', `Status update: ${formatTicketNumber(t.number)}`, `Your ticket "${t.subject}" is now: ${STATUS_LABEL[a.toValue ?? ''] ?? a.toValue}.`);
      add([t.assigneeMembershipId], 'TICKET_STATUS_CHANGED', `Status changed: ${ref}`, `${await who()} changed the status to ${STATUS_LABEL[a.toValue ?? ''] ?? a.toValue}.`);
      break;
    case 'RESOLVED':
      add([t.requesterMembershipId], 'TICKET_RESOLVED', `Resolved: ${formatTicketNumber(t.number)}`, `Your ticket "${t.subject}" was marked as resolved. If the problem is not fixed, you can reopen it.`);
      add([t.assigneeMembershipId], 'TICKET_RESOLVED', `Resolved: ${ref}`, `${await who()} resolved this ticket.`);
      break;
    case 'REOPENED':
      add(t.assigneeMembershipId ? [t.assigneeMembershipId] : await staffForTicket(t), 'TICKET_REOPENED', `Reopened: ${ref}`, `${await who()} reopened this ticket.`);
      add([t.requesterMembershipId], 'TICKET_REOPENED', `Reopened: ${formatTicketNumber(t.number)}`, `Your ticket "${t.subject}" was reopened.`);
      break;
    case 'COMMENT_ADDED': {
      const name = await who();
      if (a.actorMembershipId === t.requesterMembershipId) {
        add(t.assigneeMembershipId ? [t.assigneeMembershipId] : await staffForTicket(t), 'TICKET_COMMENTED', `New reply: ${ref}`, `${name} replied to this ticket.`);
      } else {
        add([t.requesterMembershipId], 'TICKET_COMMENTED', `New reply on ${formatTicketNumber(t.number)}`, `${name} replied to your ticket "${t.subject}".`);
        add([t.assigneeMembershipId], 'TICKET_COMMENTED', `New reply: ${ref}`, `${name} replied to this ticket.`);
      }
      break;
    }
    case 'INTERNAL_NOTE_ADDED':
      // Staff only – never the requester (internal notes are hidden from requesters).
      if (t.assigneeMembershipId !== t.requesterMembershipId) add([t.assigneeMembershipId], 'TICKET_COMMENTED', `Internal note: ${ref}`, `${await who()} added an internal note.`);
      break;
    default:
      break;
  }
  return out;
}

/** Processes one batch; returns the number of activity rows handled. */
export async function dispatchBatch(): Promise<number> {
  const created: Notification[] = [];
  const realtime: { ticketId: string; activityId: string; type: string; internal: boolean }[] = [];
  const handled = await prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM ${table('ticket_activities')} WHERE "notificationProcessedAt" IS NULL ORDER BY "createdAt" ASC LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`,
      );
      if (rows.length === 0) return 0;
      const ids = rows.map((r) => r.id);
      const activities = await tx.ticketActivity.findMany({ where: { id: { in: ids } }, orderBy: { createdAt: 'asc' } });
      const tickets = await tx.ticket.findMany({
        where: { id: { in: [...new Set(activities.map((a) => a.ticketId))] } },
        select: { id: true, organizationId: true, number: true, subject: true, requesterMembershipId: true, assigneeMembershipId: true, teamId: true },
      });
      const byId = new Map(tickets.map((t) => [t.id, t]));
      for (const a of activities) {
        const t = byId.get(a.ticketId);
        if (!t || t.organizationId !== a.organizationId) continue;
        try {
          created.push(...(await storeNotifications(tx, await draftsForActivity(a, t))));
        } catch (err) {
          // A bad row must not block the outbox; it is marked processed and logged.
          logger.error({ err, activityId: a.id }, 'failed to build notifications for activity');
        }
        realtime.push({ ticketId: a.ticketId, activityId: a.id, type: a.type, internal: a.isInternal });
      }
      await tx.ticketActivity.updateMany({ where: { id: { in: ids } }, data: { notificationProcessedAt: new Date() } });
      return ids.length;
    },
    { timeout: 30_000 },
  );
  for (const r of realtime) emitTicketActivity(r.ticketId, { ticketId: r.ticketId, activityId: r.activityId, type: r.type }, r.internal);
  await deliver(created);
  return handled;
}

export async function dispatchPendingNotifications(): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await dispatchBatch();
    total += n;
    if (n < BATCH) return total;
  }
}

// Kicks are coalesced: at most one queued run at a time (plus the periodic sweep as a safety net).
let queue: TaskQueue<{ kick: true }> | undefined;
let queued = false;
export function notificationDispatchQueue(): TaskQueue<{ kick: true }> {
  queue ??= createTaskQueue<{ kick: true }>(
    'notification-dispatch',
    async () => {
      queued = false;
      await dispatchPendingNotifications();
    },
    { attempts: 3, backoffMs: config.isTest ? 10 : 2_000, concurrency: 1 },
  );
  return queue;
}

export function kickDispatch(): void {
  // In-process queue: coalesce kicks (the handler clears the flag). BullMQ jobs may run on
  // another instance, so there every kick is enqueued (an empty batch is cheap).
  const durable = usesDurableQueue();
  if (!durable && queued) return;
  if (!durable) queued = true;
  notificationDispatchQueue()
    .enqueue({ kick: true })
    .catch((err: unknown) => {
      queued = false;
      logger.warn({ err }, 'failed to enqueue notification dispatch');
    });
}

let registered = false;
/** Wires the dispatcher to ticket activity (call once at app start). */
export function initNotificationDispatch(): void {
  if (registered) return;
  registered = true;
  onTicketActivity(kickDispatch);
}
