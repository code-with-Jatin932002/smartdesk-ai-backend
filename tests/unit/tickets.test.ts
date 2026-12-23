import { describe, expect, it } from 'vitest';
import { DEFAULT_ORGANIZATION_SETTINGS } from '../../src/modules/organizations/organization-settings.js';
import { computeDueDates, resumeSla, slaInfo } from '../../src/modules/tickets/ticket-sla.js';
import { formatTicketNumber, parseTicketNumber } from '../../src/modules/tickets/tickets.constants.js';
import { sanitizeFileName, validateUpload } from '../../src/services/storage/file-validation.js';

const t0 = new Date('2026-01-01T09:00:00Z');
const min = (n: number) => n * 60_000;

describe('SLA engine', () => {
  it('computes due dates from priority targets plus paused time', () => {
    const due = computeDueDates({ createdAt: t0, slaStartedAt: t0, pausedSeconds: 600, priority: 'CRITICAL', settings: DEFAULT_ORGANIZATION_SETTINGS });
    expect(due.firstResponseDueAt.getTime() - t0.getTime()).toBe(min(15) + 600_000);
    expect(due.dueAt.getTime() - t0.getTime()).toBe(min(240) + 600_000);
  });

  it('resuming from PENDING shifts running clocks by the paused duration', () => {
    const base = {
      firstResponseDueAt: new Date(t0.getTime() + min(60)),
      firstResponseAt: null,
      dueAt: new Date(t0.getTime() + min(480)),
      dueAtOverridden: false,
      slaPausedAt: new Date(t0.getTime() + min(10)),
      slaPausedSeconds: 0,
    };
    const resumed = resumeSla(base, DEFAULT_ORGANIZATION_SETTINGS, new Date(t0.getTime() + min(40)));
    expect(resumed.slaPausedSeconds).toBe(30 * 60);
    expect(resumed.dueAt!.getTime() - base.dueAt.getTime()).toBe(min(30));
    expect(resumed.firstResponseDueAt!.getTime() - base.firstResponseDueAt.getTime()).toBe(min(30));
    // manual due date and already-met first response are left alone
    const kept = resumeSla({ ...base, dueAtOverridden: true, firstResponseAt: t0 }, DEFAULT_ORGANIZATION_SETTINGS, new Date(t0.getTime() + min(40)));
    expect(kept.dueAt).toBeUndefined();
    expect(kept.firstResponseDueAt).toBeUndefined();
    expect(resumeSla({ ...base, slaPausedAt: null }, DEFAULT_ORGANIZATION_SETTINGS)).toEqual({});
  });

  it('reports breaches, frozen while paused', () => {
    const ticket = {
      status: 'IN_PROGRESS' as const,
      firstResponseDueAt: new Date(t0.getTime() + min(60)),
      firstResponseAt: null,
      dueAt: new Date(t0.getTime() + min(120)),
      dueAtOverridden: false,
      slaPausedAt: null,
      slaPausedSeconds: 0,
      resolvedAt: null,
      closedAt: null,
    };
    const later = new Date(t0.getTime() + min(90));
    expect(slaInfo(ticket, later)).toMatchObject({ firstResponseBreached: true, resolutionBreached: false, minutesUntilDue: 30 });
    const paused = { ...ticket, status: 'PENDING' as const, slaPausedAt: new Date(t0.getTime() + min(30)) };
    expect(slaInfo(paused, later)).toMatchObject({ firstResponseBreached: false, paused: true, minutesUntilDue: null });
  });
});

describe('ticket numbers', () => {
  it('formats and parses', () => {
    expect(formatTicketNumber(42)).toBe('TKT-000042');
    expect(parseTicketNumber('TKT-000042')).toBe(42);
    expect(parseTicketNumber('tkt-7')).toBe(7);
    expect(parseTicketNumber('42')).toBe(42);
    expect(parseTicketNumber('printer')).toBeNull();
  });
});

describe('file validation', () => {
  it('sanitises names', () => {
    expect(sanitizeFileName('../../etc/passwd.txt')).toBe('passwd.txt');
    expect(sanitizeFileName('C:\\Users\\me\\report.pdf')).toBe('report.pdf');
    expect(sanitizeFileName('a\u0000b<>|.png')).toBe('a_b___.png');
    expect(sanitizeFileName('.hidden.txt')).toBe('hidden.txt');
  });

  it('accepts text by content and rejects binary disguised as text', async () => {
    await expect(validateUpload('a.csv', Buffer.from('a,b\n1,2\n'))).resolves.toMatchObject({ mimeType: 'text/csv', sizeBytes: 8 });
    await expect(validateUpload('a.txt', Buffer.from([0x00, 0x01, 0x02]))).rejects.toThrow(/does not match/);
    await expect(validateUpload('a.html', Buffer.from('<script>'))).rejects.toThrow(/not allowed/);
  });
});
