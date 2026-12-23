/**
 * Business-hours calendar math in an IANA time zone (DST-safe), without dependencies.
 * Used for SLA targets when sla.businessHoursOnly is enabled.
 */
export interface BusinessCalendar {
  timezone: string;
  workDays: number[]; // 0 = Sunday
  start: string; // HH:MM
  end: string; // HH:MM
  holidays: string[]; // YYYY-MM-DD
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' });
    formatters.set(tz, f);
  }
  return f;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

interface LocalParts {
  y: number;
  m: number;
  d: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

export function localParts(ms: number, tz: string): LocalParts {
  const p = Object.fromEntries(formatter(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year!, m: +p.month!, d: +p.day!, hour: +p.hour!, minute: +p.minute!, second: +p.second!, weekday: WEEKDAYS[p.weekday!]! };
}

/** Offset (ms) of the zone at instant `ms`: local wall-clock minus UTC. */
function offsetAt(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** UTC instant of a local wall-clock time (y-m-d + minutes after midnight) in `tz`. */
export function zonedTimeToUtc(y: number, m: number, d: number, minutes: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d, 0, minutes);
  const off1 = offsetAt(guess - offsetAt(guess, tz), tz);
  return guess - off1;
}

const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const dateKey = (p: { y: number; m: number; d: number }) => `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;

interface Window {
  start: number;
  end: number;
  working: boolean;
  nextDayStart: number;
}

function dayWindow(ms: number, cal: BusinessCalendar): Window {
  const p = localParts(ms, cal.timezone);
  const next = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
  return {
    start: zonedTimeToUtc(p.y, p.m, p.d, toMin(cal.start), cal.timezone),
    end: zonedTimeToUtc(p.y, p.m, p.d, toMin(cal.end), cal.timezone),
    working: cal.workDays.includes(p.weekday) && !cal.holidays.includes(dateKey(p)),
    nextDayStart: zonedTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, cal.timezone),
  };
}

const MAX_DAYS = 3 * 366; // guard against calendars without working time

/** `from` + `minutes` of working time. */
export function addBusinessMinutes(from: Date, minutes: number, cal: BusinessCalendar): Date {
  let t = from.getTime();
  let remaining = Math.max(0, minutes) * 60_000;
  if (remaining === 0) return new Date(t);
  for (let i = 0; i < MAX_DAYS; i++) {
    const w = dayWindow(t, cal);
    if (w.working && t < w.end) {
      if (t < w.start) t = w.start;
      const available = w.end - t;
      if (remaining <= available) return new Date(t + remaining);
      remaining -= available;
    }
    t = w.nextDayStart;
  }
  throw new Error('Business calendar has no working time');
}

/** Working milliseconds between a and b (0 if b <= a). */
export function businessMsBetween(a: Date, b: Date, cal: BusinessCalendar): number {
  let t = a.getTime();
  const end = b.getTime();
  let total = 0;
  for (let i = 0; i < MAX_DAYS && t < end; i++) {
    const w = dayWindow(t, cal);
    if (w.working) {
      const from = Math.max(t, w.start);
      const to = Math.min(end, w.end);
      if (to > from) total += to - from;
    }
    t = w.nextDayStart;
  }
  return total;
}
