import { z } from 'zod';
import { organizationNameSchema, uuidSchema } from '../../validators/common.js';
import { paginationQuerySchema } from '../../utils/pagination.js';
import { searchQuerySchema, sortQuerySchema } from '../../utils/filtering.js';
import { ASSIGNABLE_ROLES } from '../rbac/permissions.js';

export const updateOrganizationSchema = z.object({ name: organizationNameSchema }).strict();
export type UpdateOrganizationInput = z.infer<typeof updateOrganizationSchema>;

export const membershipIdParamSchema = z.object({ membershipId: uuidSchema });

export const listMembersQuerySchema = paginationQuerySchema
  .extend(searchQuerySchema.shape)
  .extend(sortQuerySchema(['createdAt', 'role', 'user.email', 'user.firstName'] as const, 'createdAt').shape)
  .extend({
    role: z.enum(ASSIGNABLE_ROLES).optional(),
    status: z.enum(['ACTIVE', 'DEACTIVATED']).optional(),
    teamId: uuidSchema.optional(),
  });
export type ListMembersQuery = z.infer<typeof listMembersQuerySchema>;

export const updateMemberStatusSchema = z.object({ status: z.enum(['ACTIVE', 'DEACTIVATED']) }).strict();
export type UpdateMemberStatusInput = z.infer<typeof updateMemberStatusSchema>;

export const updateMemberRoleSchema = z.object({ role: z.enum(ASSIGNABLE_ROLES) }).strict();
export type UpdateMemberRoleInput = z.infer<typeof updateMemberRoleSchema>;
