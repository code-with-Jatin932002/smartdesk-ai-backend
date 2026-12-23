import { z } from 'zod';

export const MAX_PAGE_SIZE = 100;

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(20),
});
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

export function toPrismaPagination({ page, limit }: PaginationQuery) {
  return { skip: (page - 1) * limit, take: limit };
}

export function buildPaginationMeta(total: number, { page, limit }: PaginationQuery): PaginationMeta {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return { page, limit, total, totalPages, hasNextPage: page < totalPages, hasPrevPage: page > 1 };
}

/**
 * Runs a page query and its count in parallel.
 * Usage: paginate(q, (p) => db.x.findMany({ where, ...p }), () => db.x.count({ where }))
 */
export async function paginate<T>(
  query: PaginationQuery,
  findPage: (args: { skip: number; take: number }) => Promise<T[]>,
  count: () => Promise<number>,
): Promise<{ items: T[]; meta: PaginationMeta }> {
  const [items, total] = await Promise.all([findPage(toPrismaPagination(query)), count()]);
  return { items, meta: buildPaginationMeta(total, query) };
}
