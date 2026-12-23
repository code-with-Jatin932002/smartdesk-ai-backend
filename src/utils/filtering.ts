import { z } from 'zod';

export type SortOrder = 'asc' | 'desc';

/** Sort params restricted to an allow-list of fields (no arbitrary column access). */
export function sortQuerySchema<const T extends readonly [string, ...string[]]>(fields: T, defaultField: T[number], defaultOrder: SortOrder = 'desc') {
  return z.object({
    sortBy: z.enum(fields).default(defaultField as never),
    sortOrder: z.enum(['asc', 'desc']).default(defaultOrder),
  });
}

/** 'user.email' + 'asc' -> { user: { email: 'asc' } } */
export function buildOrderBy(sortBy: string, sortOrder: SortOrder): Record<string, unknown> {
  return sortBy
    .split('.')
    .reverse()
    .reduce<Record<string, unknown> | SortOrder>((acc, key) => ({ [key]: acc }), sortOrder) as Record<string, unknown>;
}

export const searchQuerySchema = z.object({
  search: z.string().trim().min(1).max(100).optional(),
});

/** Case-insensitive contains search over (possibly nested) fields: ['name', 'user.email'] */
export function buildSearchFilter(search: string | undefined, fields: string[]): Record<string, unknown> | undefined {
  if (!search) return undefined;
  return {
    OR: fields.map((field) =>
      field
        .split('.')
        .reverse()
        .reduce<Record<string, unknown>>((acc, key) => ({ [key]: acc }), { contains: search, mode: 'insensitive' }),
    ),
  };
}

export const dateRangeQuerySchema = z
  .object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: '`from` must be before `to`', path: ['from'] });

export function buildDateRangeFilter(from?: Date, to?: Date): { gte?: Date; lte?: Date } | undefined {
  if (!from && !to) return undefined;
  return { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
}

/** Merges filter fragments, dropping undefined ones: and(a, undefined, b) -> { AND: [a, b] } */
export function and(...parts: (Record<string, unknown> | undefined)[]): Record<string, unknown> {
  const defined = parts.filter((p): p is Record<string, unknown> => !!p && Object.keys(p).length > 0);
  if (defined.length === 0) return {};
  if (defined.length === 1) return defined[0]!;
  return { AND: defined };
}
