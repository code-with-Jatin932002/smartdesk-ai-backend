const UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 };

/** '15m' -> 900. Throws on malformed input (env validation already enforces the format). */
export function durationToSeconds(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value);
  if (!match) throw new Error(`Invalid duration: ${value}`);
  return Number(match[1]) * UNITS[match[2] as keyof typeof UNITS]!;
}

export const addSeconds = (date: Date, seconds: number) => new Date(date.getTime() + seconds * 1000);
export const addMinutes = (date: Date, minutes: number) => addSeconds(date, minutes * 60);
export const addHours = (date: Date, hours: number) => addSeconds(date, hours * 3600);
export const addDays = (date: Date, days: number) => addSeconds(date, days * 86_400);
