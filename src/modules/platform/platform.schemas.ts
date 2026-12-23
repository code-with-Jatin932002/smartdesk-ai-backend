import { z } from 'zod';
import { paginationQuerySchema } from '../../utils/pagination.js';
import { searchQuerySchema } from '../../utils/filtering.js';
import { uuidSchema } from '../../validators/common.js';

const boolQuery = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();

export const listOrganizationsQuerySchema = paginationQuerySchema.extend(searchQuerySchema.shape).extend({ isActive: boolQuery });
export type ListOrganizationsQuery = z.infer<typeof listOrganizationsQuerySchema>;

export const listUsersQuerySchema = paginationQuerySchema.extend(searchQuerySchema.shape).extend({
  isActive: boolQuery,
  platformRole: z.enum(['SUPER_ADMIN']).optional(),
});
export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;

export const organizationIdParamSchema = z.object({ organizationId: uuidSchema });
export const userIdParamSchema = z.object({ userId: uuidSchema });
export const updateActiveStatusSchema = z.object({ isActive: z.boolean() }).strict();
