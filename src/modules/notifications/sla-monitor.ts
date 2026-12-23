import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { Prisma, type Notification, type SlaEventKind } from '../../generated/prisma/client.js';
import { emitTicketActivity } from '../../realtime/socket.js';
import { withTransaction } from '../../utils/transaction.js';
import { recordAudit } from '../audit/audit.service.js';
import { table } from '../kb/kb-vector-store.js';
import { normalizeSettings, type OrganizationSettings } from '../organizations/organization-settings.js';
import { SLA_RUNNING_STATUSES, formatTicketNumber } from '../tickets/tickets.constants.js';
import { adminsOf } from './notification-dispatcher.js';
import { deliver, storeNotifications, type NotificationDraft } from './notifications.service.js';

/**
 * SLA monitor (runs every minute; idempotent and safe on several instances):
 *  - "approaching" when warningThresholdPercent of the target has elapsed,
 *  - "breached" once the due date passes,
 *  - escalation levels N minutes after a resolution breach.
 * Each event is recorded in sla_events, unique per (ticket, kind, dueAt, level): the insert
 * is the lock – only the run that inserts it sends notifications. A changed due date
 * (priority change, pause/resume) produces fresh events. It NEVER changes status, priority
 * or assignment; it only informs people (and raises the informational escalationLevel).
 */

interface Candidate {
  id: string;
  organizationId: string;
  number: number;
  subject: string;
  status: string;
  priority: string;
  requesterMembershipId: string;
  assigneeMembershipId: string | null;
  teamId: string | null;
  createdAt: Date;
  slaStartedAt: Date;
  firstResponseAt: Date | null;
  firstResponseDueAt: Date;
  dueAt: Date;
  escalationLevel: number;
}

interface PlannedEvent {
  kind: SlaEventKind;
  dueAt: Date;
  level: number;
}

const MIN_WARNING_FRACTION = 0.5; // lowest allowed warningThresholdPercent

async function loadCandidates(now: Date, limit: number): Promise<Candidate[]> {
  // Compare as text: the enum type lives in the configured schema (not necessarily public).
  const statuses = Prisma.join(SLA_RUNNING_STATUSES.map((s) => Prisma.sql`${s}`));
  // Cheap SQL pre-filter (uses the lowest possible warning threshold); exact checks below.
  return prisma.$queryRaw<Candidate[]>(Prisma.sql`
    SELECT id, "organizationId", number, subject, status::text AS status, priority::text AS priority,
           "requesterMembershipId", "assigneeMembershipId", "teamId", "createdAt", "slaStartedAt",
           "firstResponseAt", "firstResponseDueAt", "dueAt", "escalationLevel"
    FROM ${table('tickets')}
    WHERE status::text IN (${statuses}) AND "slaPausedAt" IS NULL
      AND (
        ("firstResponseAt" IS NULL AND ${now} >= "createdAt" + ("firstResponseDueAt" - "createdAt") * ${MIN_WARNING_FRACTION}::float8)
        OR ${now} >= "slaStartedAt" + ("dueAt" - "slaStartedAt") * ${MIN_WARNING_FRACTION}::float8
      )
    ORDER BY "dueAt" ASC
    LIMIT ${limit}`);
}

export function plannedEvents(t: Candidate, settings: OrganizationSettings, now: Date): PlannedEvent[] {
  const pct = settings.sla.warningThresholdPercent / 100;
  const out: PlannedEvent[] = [];
  const reached = (start: Date, due: Date) => now.getTime() >= start.getTime() + (due.getTime() - start.getTime()) * pct;
  if (!t.firstResponseAt) {
    if (now > t.firstResponseDueAt) out.push({ kind: 'FIRST_RESPONSE_BREACHED', dueAt: t.firstResponseDueAt, level: 0 });
    else if (reached(t.createdAt, t.firstResponseDueAt)) out.push({ kind: 'FIRST_RESPONSE_WARNING', dueAt: t.firstResponseDueAt, level: 0 });
  }
  if (now > t.dueAt) {
    out.push({ kind: 'RESOLUTION_BREACHED', dueAt: t.dueAt, level: 0 });
    if (settings.sla.escalation.enabled) {
      settings.sla.escalation.levels.forEach((lvl, i) => {
        if (now.getTime() >= t.dueAt.getTime() + lvl.afterMinutes * 60_000) out.push({ kind: 'ESCALATED', dueAt: t.dueAt, level: i + 1 });
      });
    }
  } else if (reached(t.slaStartedAt, t.dueAt)) {
    out.push({ kind: 'RESOLUTION_WARNING', dueAt: t.dueAt, level: 0 });
  }
  return out;
}

const eventKey = (ticketId: string, e: PlannedEvent) => `${ticketId}|${e.kind}|${e.dueAt.toISOString()}|${e.level}`;

async function teamStaff(organizationId: string, teamId: string | null): Promise<string[]> {
  if (!teamId) return [];
  const m = await prisma.teamMember.findMany({
    where: { organizationId, teamId, membership: { status: 'ACTIVE', role: { in: ['IT_ADMIN', 'IT_SUPPORT_AGENT'] } } },
    select: { membershipId: true },
  });
  return m.map((x) => x.membershipId);
}

async function recipientsFor(t: Candidate, e: PlannedEvent, settings: OrganizationSettings): Promise<string[]> {
  const admins = () => adminsOf(t.organizationId);
  if (e.kind === 'ESCALATED') {
    const targets = settings.sla.escalation.levels[e.level - 1]?.notify ?? ['ADMINS'];
    const ids: string[] = [];
    if (targets.includes('ASSIGNEE') && t.assigneeMembershipId) ids.push(t.assigneeMembershipId);
    if (targets.includes('TEAM')) ids.push(...(await teamStaff(t.organizationId, t.teamId)));
    if (targets.includes('ADMINS') || ids.length === 0) ids.push(...(await admins()));
    return ids;
  }
  if (e.kind.endsWith('_BREACHED')) {
    // Breaches go to the assignee (or team) AND the admins.
    const base = t.assigneeMembershipId ? [t.assigneeMembershipId] : await teamStaff(t.organizationId, t.teamId);
    return [...base, ...(await admins())];
  }
  // Warnings: whoever is responsible; admins when nobody is.
  if (t.assigneeMembershipId) return [t.assigneeMembershipId];
  const team = await teamStaff(t.organizationId, t.teamId);
  return team.length ? team : admins();
}

function text(t: Candidate, e: PlannedEvent, now: Date): { type: NotificationDraft['type']; title: string; body: string } {
  const ref = `${formatTicketNumber(t.number)}: ${t.subject}`;
  const mins = Math.round((e.dueAt.getTime() - now.getTime()) / 60_000);
  const what = e.kind.startsWith('FIRST_RESPONSE') ? 'first response' : 'resolution';
  switch (e.kind) {
    case 'FIRST_RESPONSE_WARNING':
    case 'RESOLUTION_WARNING':
      return { type: 'SLA_APPROACHING', title: `SLA approaching: ${ref}`, body: `The ${what} target (${t.priority}) is due in ${Math.max(0, mins)} minute(s).` };
    case 'FIRST_RESPONSE_BREACHED':
    case 'RESOLUTION_BREACHED':
      return { type: 'SLA_BREACHED', title: `SLA breached: ${ref}`, body: `The ${what} target (${t.priority}) was due at ${e.dueAt.toISOString()} and has been missed.` };
    case 'ESCALATED':
      return { type: 'TICKET_ESCALATED', title: `Escalated (level ${e.level}): ${ref}`, body: `This ${t.priority} ticket breached its resolution SLA ${Math.abs(mins)} minute(s) ago and needs attention.` };
  }
}

export async function runSlaMonitor(now = new Date(), limit = 1000): Promise<{ events: number; notifications: number }> {
  const candidates = await loadCandidates(now, limit);
  if (!candidates.length) return { events: 0, notifications: 0 };

  const orgIds = [...new Set(candidates.map((c) => c.organizationId))];
  const orgs = await prisma.organization.findMany({ where: { id: { in: orgIds }, isActive: true }, select: { id: true, settings: true } });
  const settingsOf = new Map(orgs.map((o) => [o.id, normalizeSettings(o.settings)]));
  const existing = await prisma.slaEvent.findMany({ where: { ticketId: { in: candidates.map((c) => c.id) } }, select: { ticketId: true, kind: true, dueAt: true, level: true } });
  const seen = new Set(existing.map((e) => eventKey(e.ticketId, e)));

  let events = 0;
  const created: Notification[] = [];
  for (const t of candidates) {
    const settings = settingsOf.get(t.organizationId);
    if (!settings) continue; // inactive organization
    const todo = plannedEvents(t, settings, now).filter((e) => !seen.has(eventKey(t.id, e)));
    for (const e of todo) {
      try {
        const recipients = await recipientsFor(t, e, settings);
        const msg = text(t, e, now);
        let activityId: string | null = null;
        const inserted = await withTransaction(async (tx) => {
          const rows = await tx.slaEvent.createManyAndReturn({ data: [{ organizationId: t.organizationId, ticketId: t.id, kind: e.kind, dueAt: e.dueAt, level: e.level, occurredAt: now }], skipDuplicates: true });
          if (rows.length === 0) return false; // another run got it first
          if (e.kind !== 'FIRST_RESPONSE_WARNING' && e.kind !== 'RESOLUTION_WARNING') {
            const activity = await tx.ticketActivity.create({
              data: {
                organizationId: t.organizationId,
                ticketId: t.id,
                actorMembershipId: null,
                type: e.kind === 'ESCALATED' ? 'ESCALATED' : 'SLA_BREACHED',
                toValue: e.kind === 'ESCALATED' ? `level ${e.level}` : e.kind,
                metadata: { kind: e.kind, dueAt: e.dueAt.toISOString(), level: e.level },
                isInternal: true,
                notificationProcessedAt: now, // notifications are created right here
              },
            });
            activityId = activity.id;
            await recordAudit(tx, {
              action: e.kind === 'ESCALATED' ? 'sla.escalated' : 'sla.breached',
              organizationId: t.organizationId,
              actorUserId: null,
              targetType: 'ticket',
              targetId: t.id,
              metadata: { ticketNumber: formatTicketNumber(t.number), kind: e.kind, level: e.level, dueAt: e.dueAt.toISOString() },
            });
          } else {
            await tx.ticketActivity.create({
              data: { organizationId: t.organizationId, ticketId: t.id, actorMembershipId: null, type: 'SLA_WARNING', toValue: e.kind, metadata: { kind: e.kind, dueAt: e.dueAt.toISOString() }, isInternal: true, notificationProcessedAt: now },
            });
          }
          if (e.kind === 'ESCALATED') {
            await tx.ticket.updateMany({ where: { id: t.id, organizationId: t.organizationId, escalationLevel: { lt: e.level } }, data: { escalationLevel: e.level } });
          }
          created.push(
            ...(await storeNotifications(
              tx,
              recipients.map((r) => ({
                organizationId: t.organizationId,
                recipientMembershipId: r,
                ...msg,
                ticketId: t.id,
                data: { slaEvent: e.kind, level: e.level, dueAt: e.dueAt.toISOString() },
                dedupeKey: `sla:${eventKey(t.id, e)}`,
              })),
            )),
          );
          return true;
        });
        if (inserted) {
          events++;
          if (activityId) emitTicketActivity(t.id, { ticketId: t.id, activityId, type: e.kind }, true);
        }
      } catch (err) {
        logger.error({ err, ticketId: t.id, kind: e.kind }, 'sla monitor failed for ticket');
      }
    }
  }
  await deliver(created);
  if (events) logger.info({ events, notifications: created.length }, 'sla monitor run');
  return { events, notifications: created.length };
}

/**
 * Reminders (deduplicated): requester replies awaited on PENDING tickets, and tickets that
 * nobody picked up. Sent once per pause period / ticket.
 */
export async function runReminders(now = new Date(), limit = 500): Promise<number> {
  const orgs = await prisma.organization.findMany({ where: { isActive: true }, select: { id: true, settings: true } });
  const drafts: NotificationDraft[] = [];
  for (const o of orgs) {
    const r = normalizeSettings(o.settings).sla.reminders;
    if (r.pendingReplyHours) {
      const pending = await prisma.ticket.findMany({
        where: { organizationId: o.id, status: 'PENDING', slaPausedAt: { lte: new Date(now.getTime() - r.pendingReplyHours * 3_600_000) } },
        select: { id: true, number: true, subject: true, requesterMembershipId: true, slaPausedAt: true },
        take: limit,
      });
      for (const t of pending) {
        const title: string = t.subject;
        drafts.push({
          organizationId: o.id,
          recipientMembershipId: t.requesterMembershipId,
          type: 'REMINDER',
          title: `Waiting for your reply: ${formatTicketNumber(t.number)}`,
          body: `IT support is waiting for your reply on "${title}". Reply on the ticket so we can continue.`,
          ticketId: t.id,
          dedupeKey: `reminder:pending:${t.id}:${t.slaPausedAt!.toISOString()}`,
        });
      }
    }
    if (r.unassignedMinutes) {
      const unassigned = await prisma.ticket.findMany({
        where: { organizationId: o.id, status: { in: ['OPEN', 'REOPENED'] }, assigneeMembershipId: null, updatedAt: { lte: new Date(now.getTime() - r.unassignedMinutes * 60_000) } },
        select: { id: true, number: true, subject: true, teamId: true, updatedAt: true },
        take: limit,
      });
      const admins = unassigned.length ? await adminsOf(o.id) : [];
      for (const t of unassigned) {
        const title: string = t.subject;
        const team = await teamStaff(o.id, t.teamId);
        for (const m of team.length ? team : admins) {
          drafts.push({
            organizationId: o.id,
            recipientMembershipId: m,
            type: 'REMINDER',
            title: `Unassigned ticket: ${formatTicketNumber(t.number)}: ${title}`,
            body: `This ticket has been waiting for an owner for over ${r.unassignedMinutes} minutes.`,
            ticketId: t.id,
            dedupeKey: `reminder:unassigned:${t.id}:${t.updatedAt.toISOString()}`,
          });
        }
      }
    }
  }
  const created = await storeNotifications(prisma, drafts);
  await deliver(created);
  return created.length;
}
