import { z } from 'zod';
import { AppError } from '../../utils/app-error.js';

export const MAX_RANGE_DAYS = 366;
export const INTERVALS = ['day', 'week', 'month'] as const;
export type Interval = (typeof INTERVALS)[number];

/** ?from=2026-01-01&to=2026-01-31 (dates or ISO datetimes). Default: last 30 days. */
export const rangeQuerySchema = z
  .object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    interval: z.enum(INTERVALS).optional(),
  })
  .strict();
export type RangeQuery = z.infer<typeof rangeQuerySchema>;

export const pagedRangeQuerySchema = rangeQuerySchema.extend({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type PagedRangeQuery = z.infer<typeof pagedRangeQuerySchema>;

export const REPORT_TYPES = ['tickets', 'agents', 'sla', 'categories', 'ai-usage'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];
export const reportParamSchema = z.object({ type: z.enum(REPORT_TYPES) });
export const reportQuerySchema = pagedRangeQuerySchema.extend({
  format: z.enum(['json', 'csv']).default('json'),
  status: z.enum(['OPEN', 'IN_PROGRESS', 'PENDING', 'RESOLVED', 'CLOSED', 'REOPENED']).optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).optional(),
  category: z.string().trim().min(1).max(40).optional(),
});
export type ReportQuery = z.infer<typeof reportQuerySchema>;

export const platformOrgsQuerySchema = pagedRangeQuerySchema.extend({
  sort: z.enum(['tickets', 'members', 'aiTokens', 'name', 'lastActivity']).default('tickets'),
  search: z.string().trim().min(1).max(100).optional(),
});
export type PlatformOrgsQuery = z.infer<typeof platformOrgsQuerySchema>;

export interface Range {
  from: Date;
  to: Date;
  interval: Interval;
}

export function resolveRange(q: RangeQuery, now = new Date()): Range {
  const to = q.to ?? now;
  const from = q.from ?? new Date(to.getTime() - 30 * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw AppError.badRequest('Invalid date range');
  if (from >= to) throw AppError.badRequest('"from" must be before "to"');
  const days = (to.getTime() - from.getTime()) / 86_400_000;
  if (days > MAX_RANGE_DAYS) throw AppError.badRequest(`Date range cannot exceed ${MAX_RANGE_DAYS} days`);
  const interval: Interval = q.interval ?? (days <= 62 ? 'day' : days <= 180 ? 'week' : 'month');
  // Guard against huge series (e.g. 366 daily buckets is fine; cap anyway).
  if (interval === 'day' && days > MAX_RANGE_DAYS) throw AppError.badRequest('Range too long for daily interval');
  return { from, to, interval };
}
