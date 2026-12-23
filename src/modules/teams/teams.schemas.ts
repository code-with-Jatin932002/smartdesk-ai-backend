import { z } from 'zod';
import { paginationQuerySchema } from '../../utils/pagination.js';
import { searchQuerySchema } from '../../utils/filtering.js';
import { uuidSchema } from '../../validators/common.js';

const teamName = z.string().trim().min(2, 'Too short').max(80, 'Too long');
const description = z.string().trim().max(500).nullable();

export const createTeamSchema = z.object({ name: teamName, description: description.optional() }).strict();
export type CreateTeamInput = z.infer<typeof createTeamSchema>;

export const updateTeamSchema = z
  .object({ name: teamName.optional(), description: description.optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one field to update' });
export type UpdateTeamInput = z.infer<typeof updateTeamSchema>;

export const teamIdParamSchema = z.object({ teamId: uuidSchema });
export const teamMemberParamSchema = z.object({ teamId: uuidSchema, membershipId: uuidSchema });
export const addTeamMemberSchema = z.object({ membershipId: uuidSchema }).strict();

export const listTeamsQuerySchema = paginationQuerySchema.extend(searchQuerySchema.shape).extend({
  mine: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});
export type ListTeamsQuery = z.infer<typeof listTeamsQuerySchema>;
