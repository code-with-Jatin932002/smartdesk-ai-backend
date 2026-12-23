import { describe, expect, it } from 'vitest';
import { addBusinessMinutes, businessMsBetween, zonedTimeToUtc } from '../../src/modules/tickets/business-hours.js';
import { computeDueDates, resumeSla, slaInfo } from '../../src/modules/tickets/ticket-sla.js';
import { DEFAULT_ORGANIZATION_SETTINGS, organizationSettingsSchema, type OrganizationSettings } from '../../src/modules/organizations/organization-settings.js';
import { plannedEvents } from '../../src/modules/notifications/sla-monitor.js';
import { updatePreferencesSchema, normalizePreferences } from '../../src/modules/notifications/notification-preferences.js';

const UTC_9_TO_5 = { timezone: 'UTC', workDays: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', holidays: [] as string[] };
const iso = (d: Date) => d.toISOString();

describe('business-hours calendar', () => {
  it('adds working minutes within a day', () => {
    // Monday 2026-12-14 10:00 UTC + 60 min
    expect(iso(addBusinessMinutes(new Date('2026-12-14T10:00:00Z'), 60, UTC_9_TO_5))).toBe('2026-12-14T11:00:00.000Z');
  });

  it('rolls over the evening and the weekend', () => {
    // Friday 16:00 + 120 working minutes -> Monday 10:00
    expect(iso(addBusinessMinutes(new Date('2026-12-18T16:00:00Z'), 120, UTC_9_TO_5))).toBe('2026-12-21T10:00:00.000Z');
    // Saturday -> starts Monday 09:00
    expect(iso(addBusinessMinutes(new Date('2026-12-19T12:00:00Z'), 30, UTC_9_TO_5))).toBe('2026-12-21T09:30:00.000Z');
  });

  it('skips holidays', () => {
    const cal = { ...UTC_9_TO_5, holidays: ['2026-12-21'] };
    expect(iso(addBusinessMinutes(new Date('2026-12-18T16:00:00Z'), 120, cal))).toBe('2026-12-22T10:00:00.000Z');
  });

  it('respects time zones and DST', () => {
    const ny = { ...UTC_9_TO_5, timezone: 'America/New_York' };
    // 09:00 New York in winter = 14:00 UTC, in summer = 13:00 UTC
    expect(iso(new Date(zonedTimeToUtc(2026, 12, 14, 9 * 60, 'America/New_York')))).toBe('2026-12-14T14:00:00.000Z');
    expect(iso(new Date(zonedTimeToUtc(2026, 7, 14, 9 * 60, 'America/New_York')))).toBe('2026-07-14T13:00:00.000Z');
    // Before opening in NY (13:00 UTC = 08:00 EST) + 60 -> 10:00 EST = 15:00 UTC
    expect(iso(addBusinessMinutes(new Date('2026-12-14T13:00:00Z'), 60, ny))).toBe('2026-12-14T15:00:00.000Z');
    const kolkata = { ...UTC_9_TO_5, timezone: 'Asia/Kolkata' };
    expect(iso(addBusinessMinutes(new Date('2026-12-14T03:30:00Z'), 30, kolkata))).toBe('2026-12-14T04:00:00.000Z');
  });

  it('measures working time between two instants', () => {
    expect(businessMsBetween(new Date('2026-12-18T16:00:00Z'), new Date('2026-12-21T10:00:00Z'), UTC_9_TO_5)).toBe(120 * 60_000);
    expect(businessMsBetween(new Date('2026-12-21T10:00:00Z'), new Date('2026-12-18T16:00:00Z'), UTC_9_TO_5)).toBe(0);
  });

  it('rejects invalid calendars in settings', () => {
    const bad = (sla: Record<string, unknown>) =>
      organizationSettingsSchema.safeParse({ ...DEFAULT_ORGANIZATION_SETTINGS, sla: { ...DEFAULT_ORGANIZATION_SETTINGS.sla, ...sla } }).success;
    expect(bad({ businessHours: { ...UTC_9_TO_5, timezone: 'Mars/Olympus' } })).toBe(false);
    expect(bad({ businessHours: { ...UTC_9_TO_5, start: '18:00', end: '09:00' } })).toBe(false);
    expect(bad({ escalation: { enabled: true, levels: [{ afterMinutes: 60, notify: ['ADMINS'] }, { afterMinutes: 30, notify: ['TEAM'] }] } })).toBe(false);
    expect(bad({})).toBe(true);
  });
});

describe('SLA engine with business hours', () => {
  const settings: OrganizationSettings = { ...DEFAULT_ORGANIZATION_SETTINGS, sla: { ...DEFAULT_ORGANIZATION_SETTINGS.sla, businessHoursOnly: true, businessHours: UTC_9_TO_5 } };

  it('computes due dates in working time (priority based)', () => {
    const created = new Date('2026-12-18T16:30:00Z'); // Friday 16:30
    const t = settings.sla.high;
    const due = computeDueDates({ createdAt: created, slaStartedAt: created, pausedSeconds: 0, priority: 'HIGH', settings });
    expect(iso(due.firstResponseDueAt)).toBe(iso(addBusinessMinutes(created, t.firstResponseMinutes, UTC_9_TO_5)));
    expect(due.firstResponseDueAt.getTime()).toBeGreaterThan(new Date('2026-12-21T09:00:00Z').getTime()); // after the weekend
    const calendar = computeDueDates({ createdAt: created, slaStartedAt: created, pausedSeconds: 0, priority: 'HIGH', settings: DEFAULT_ORGANIZATION_SETTINGS });
    expect(iso(calendar.firstResponseDueAt)).toBe(iso(new Date(created.getTime() + t.firstResponseMinutes * 60_000)));
  });

  it('resume keeps the remaining WORKING time', () => {
    const pausedAt = new Date('2026-12-18T16:00:00Z'); // Fri 16:00, 1 working hour left until due
    const base = {
      firstResponseDueAt: new Date('2026-12-18T17:00:00Z'),
      firstResponseAt: null,
      dueAt: new Date('2026-12-18T17:00:00Z'),
      dueAtOverridden: false,
      slaPausedAt: pausedAt,
      slaPausedSeconds: 0,
    };
    const resumed = resumeSla(base, settings, new Date('2026-12-21T09:00:00Z')); // Monday 09:00
    expect(iso(resumed.dueAt!)).toBe('2026-12-21T10:00:00.000Z');
  });

  it('reports state and countdown', () => {
    const now = new Date('2026-12-20T12:00:00Z');
    const ticket = {
      status: 'OPEN' as const,
      resolvedAt: null,
      closedAt: null,
      firstResponseDueAt: new Date('2026-12-20T12:30:00Z'),
      firstResponseAt: null,
      dueAt: new Date('2026-12-20T13:00:00Z'),
      dueAtOverridden: false,
      slaPausedAt: null,
      slaPausedSeconds: 0,
      slaStartedAt: new Date('2026-12-20T09:00:00Z'),
      escalationLevel: 0,
    };
    const info = slaInfo(ticket, now, 75);
    expect(info.state).toBe('at_risk');
    expect(info.percentElapsed).toBe(75);
    expect(info.minutesUntilDue).toBe(60);
    expect(slaInfo({ ...ticket, dueAt: new Date('2026-12-20T11:00:00Z') }, now).state).toBe('breached');
    expect(slaInfo({ ...ticket, dueAt: new Date('2026-12-21T09:00:00Z') }, now).state).toBe('on_track');
  });
});

describe('SLA monitor planning', () => {
  const t = {
    id: 't',
    organizationId: 'o',
    number: 1,
    subject: 'x',
    status: 'OPEN',
    priority: 'HIGH',
    requesterMembershipId: 'r',
    assigneeMembershipId: null,
    teamId: null,
    createdAt: new Date('2026-12-20T08:00:00Z'),
    slaStartedAt: new Date('2026-12-20T08:00:00Z'),
    firstResponseAt: null,
    firstResponseDueAt: new Date('2026-12-20T09:00:00Z'),
    dueAt: new Date('2026-12-20T16:00:00Z'),
    escalationLevel: 0,
  };
  const kinds = (now: string, s = DEFAULT_ORGANIZATION_SETTINGS) => plannedEvents(t, s, new Date(now)).map((e) => `${e.kind}${e.level ? e.level : ''}`);

  it('warns, breaches and escalates by level', () => {
    expect(kinds('2026-12-20T08:10:00Z')).toEqual([]);
    expect(kinds('2026-12-20T08:50:00Z')).toEqual(['FIRST_RESPONSE_WARNING']);
    expect(kinds('2026-12-20T14:30:00Z')).toEqual(['FIRST_RESPONSE_BREACHED', 'RESOLUTION_WARNING']);
    expect(kinds('2026-12-20T16:01:00Z')).toEqual(['FIRST_RESPONSE_BREACHED', 'RESOLUTION_BREACHED', 'ESCALATED1']);
    expect(kinds('2026-12-20T17:01:00Z')).toEqual(['FIRST_RESPONSE_BREACHED', 'RESOLUTION_BREACHED', 'ESCALATED1', 'ESCALATED2']);
  });

  it('honours disabled escalation and first response already given', () => {
    const noEsc = { ...DEFAULT_ORGANIZATION_SETTINGS, sla: { ...DEFAULT_ORGANIZATION_SETTINGS.sla, escalation: { enabled: false, levels: [] } } };
    expect(kinds('2026-12-20T17:01:00Z', noEsc)).toEqual(['FIRST_RESPONSE_BREACHED', 'RESOLUTION_BREACHED']);
    expect(plannedEvents({ ...t, firstResponseAt: new Date('2026-12-20T08:30:00Z') }, DEFAULT_ORGANIZATION_SETTINGS, new Date('2026-12-20T10:00:00Z'))).toEqual([]);
  });
});

describe('notification preferences', () => {
  it('cannot mute breaches/escalations and normalizes stored values', () => {
    expect(updatePreferencesSchema.safeParse({ mutedTypes: ['SLA_BREACHED'] }).success).toBe(false);
    expect(updatePreferencesSchema.safeParse({ mutedTypes: ['TICKET_COMMENTED'] }).success).toBe(true);
    expect(updatePreferencesSchema.safeParse({}).success).toBe(false);
    expect(normalizePreferences({ emailEnabled: 'yes' })).toEqual({ emailEnabled: true, mutedTypes: [] });
    expect(normalizePreferences(null)).toEqual({ emailEnabled: true, mutedTypes: [] });
  });
});
