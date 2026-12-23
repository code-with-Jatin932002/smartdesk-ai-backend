import type { TicketCategory, TicketPriority, TicketStatus } from '../../generated/prisma/enums.js';

export const TICKET_CATEGORIES = [
  'HARDWARE',
  'SOFTWARE',
  'NETWORK',
  'EMAIL',
  'SECURITY',
  'ACCESS_MANAGEMENT',
  'OTHER',
] as const satisfies readonly TicketCategory[];

export const TICKET_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const satisfies readonly TicketPriority[];

export const TICKET_STATUSES = [
  'OPEN',
  'IN_PROGRESS',
  'PENDING',
  'RESOLVED',
  'CLOSED',
  'REOPENED',
] as const satisfies readonly TicketStatus[];

/** Statuses in which work is still owed (SLA clock running unless PENDING). */
export const ACTIVE_STATUSES: readonly TicketStatus[] = ['OPEN', 'IN_PROGRESS', 'PENDING', 'REOPENED'];

/** Statuses whose resolution clock is running (PENDING = paused). */
export const SLA_RUNNING_STATUSES: readonly TicketStatus[] = ['OPEN', 'IN_PROGRESS', 'REOPENED'];

/**
 * Status changes allowed through PATCH /tickets/:id/status by support staff.
 * RESOLVED is only reachable through /resolve (requires resolution details),
 * REOPENED only through /reopen. CLOSED has extra rules (see tickets.service).
 */
export const STAFF_STATUS_TRANSITIONS: Readonly<Record<TicketStatus, readonly TicketStatus[]>> = {
  OPEN: ['IN_PROGRESS', 'PENDING', 'CLOSED'],
  IN_PROGRESS: ['OPEN', 'PENDING', 'CLOSED'],
  PENDING: ['IN_PROGRESS', 'OPEN', 'CLOSED'],
  REOPENED: ['IN_PROGRESS', 'PENDING', 'CLOSED'],
  RESOLVED: ['CLOSED'],
  CLOSED: [],
};

export const RESOLVABLE_STATUSES: readonly TicketStatus[] = ['OPEN', 'IN_PROGRESS', 'PENDING', 'REOPENED'];

export function formatTicketNumber(n: number): string {
  return `TKT-${String(n).padStart(6, '0')}`;
}

/** Accepts "123", "TKT-123", "tkt-000123". */
export function parseTicketNumber(input: string): number | null {
  const m = /^(?:tkt-)?0*(\d{1,9})$/i.exec(input.trim());
  return m ? Number(m[1]) : null;
}
