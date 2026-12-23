import type { Ticket, TicketPriority } from '../../generated/prisma/client.js';
import type { OrganizationSettings } from '../organizations/organization-settings.js';
import { addBusinessMinutes, businessMsBetween, type BusinessCalendar } from './business-hours.js';
import { SLA_RUNNING_STATUSES } from './tickets.constants.js';

/**
 * SLA clocks. Targets come from the organization's priority-based policy and are measured
 * either in calendar time (24x7) or in working time of the business calendar
 * (sla.businessHoursOnly).
 *
 *   firstResponseDueAt = createdAt    + firstResponse target (+ paused time)
 *   dueAt              = slaStartedAt + resolution target    (+ paused time)
 * PENDING pauses both clocks; leaving PENDING moves the running due dates by the pause.
 */
export function slaTargets(settings: OrganizationSettings, priority: TicketPriority) {
  const key = priority.toLowerCase() as 'low' | 'medium' | 'high' | 'critical';
  return settings.sla[key];
}

const addMs = (d: Date, ms: number) => new Date(d.getTime() + ms);

const calendarOf = (settings: OrganizationSettings): BusinessCalendar | null => (settings.sla.businessHoursOnly ? settings.sla.businessHours : null);

/** start + target minutes, in working time when the org uses business hours. */
export function addSlaMinutes(start: Date, minutes: number, settings: OrganizationSettings): Date {
  const cal = calendarOf(settings);
  return cal ? addBusinessMinutes(start, minutes, cal) : addMs(start, minutes * 60_000);
}

export function computeDueDates(params: {
  createdAt: Date;
  slaStartedAt: Date;
  pausedSeconds: number;
  priority: TicketPriority;
  settings: OrganizationSettings;
}) {
  const t = slaTargets(params.settings, params.priority);
  const paused = params.pausedSeconds * 1000;
  return {
    firstResponseDueAt: addMs(addSlaMinutes(params.createdAt, t.firstResponseMinutes, params.settings), paused),
    dueAt: addMs(addSlaMinutes(params.slaStartedAt, t.resolutionMinutes, params.settings), paused),
  };
}

type SlaFields = Pick<
  Ticket,
  'firstResponseDueAt' | 'firstResponseAt' | 'dueAt' | 'dueAtOverridden' | 'slaPausedAt' | 'slaPausedSeconds'
>;

/** Fields to write when a ticket leaves PENDING: shifts the running due dates by the pause. */
export interface SlaResumeUpdate {
  slaPausedAt?: null;
  slaPausedSeconds?: number;
  firstResponseDueAt?: Date;
  dueAt?: Date;
}

export function resumeSla(ticket: SlaFields, settings: OrganizationSettings, now = new Date()): SlaResumeUpdate {
  if (!ticket.slaPausedAt) return {};
  const pausedAt = ticket.slaPausedAt;
  const pausedMs = Math.max(0, now.getTime() - pausedAt.getTime());
  const cal = calendarOf(settings);
  // Business hours: the remaining WORKING time at pause is carried over from now.
  const shift = (due: Date) => (cal ? (due > pausedAt ? addBusinessMinutes(now, businessMsBetween(pausedAt, due, cal) / 60_000, cal) : addMs(due, pausedMs)) : addMs(due, pausedMs));
  return {
    slaPausedAt: null,
    slaPausedSeconds: ticket.slaPausedSeconds + Math.round(pausedMs / 1000),
    ...(ticket.firstResponseAt ? {} : { firstResponseDueAt: shift(ticket.firstResponseDueAt) }),
    ...(ticket.dueAtOverridden ? {} : { dueAt: shift(ticket.dueAt) }),
  };
}

export type SlaState = 'met' | 'breached' | 'paused' | 'at_risk' | 'on_track' | 'stopped';

export function slaInfo(
  ticket: SlaFields & Pick<Ticket, 'status' | 'resolvedAt' | 'closedAt'> & Partial<Pick<Ticket, 'slaStartedAt' | 'escalationLevel'>>,
  now = new Date(),
  warnPercent = 75,
) {
  const ref = ticket.slaPausedAt ?? now;
  const resolutionEnd = ticket.resolvedAt ?? ticket.closedAt ?? ref;
  const running = SLA_RUNNING_STATUSES.includes(ticket.status);
  const total = ticket.dueAt.getTime() - (ticket.slaStartedAt?.getTime() ?? ticket.dueAt.getTime());
  const elapsed = (ticket.slaPausedAt ?? now).getTime() - (ticket.slaStartedAt?.getTime() ?? now.getTime());
  const percentElapsed = total > 0 ? Math.max(0, Math.min(999, Math.round((elapsed / total) * 100))) : null;
  const resolutionBreached = resolutionEnd > ticket.dueAt;
  const done = ticket.resolvedAt !== null || ticket.closedAt !== null;
  const state: SlaState = done
    ? resolutionBreached
      ? 'breached'
      : 'met'
    : resolutionBreached
      ? 'breached'
      : ticket.slaPausedAt
        ? 'paused'
        : !running
          ? 'stopped'
          : (percentElapsed ?? 0) >= warnPercent
            ? 'at_risk'
            : 'on_track';
  return {
    state,
    percentElapsed,
    escalationLevel: ticket.escalationLevel ?? 0,
    firstResponseDueAt: ticket.firstResponseDueAt,
    firstResponseAt: ticket.firstResponseAt,
    firstResponseBreached: (ticket.firstResponseAt ?? ref) > ticket.firstResponseDueAt,
    resolutionDueAt: ticket.dueAt,
    resolutionBreached,
    paused: ticket.slaPausedAt !== null,
    minutesUntilDue: running ? Math.round((ticket.dueAt.getTime() - now.getTime()) / 60_000) : null,
  };
}
