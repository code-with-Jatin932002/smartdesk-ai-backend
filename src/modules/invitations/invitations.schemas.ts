import { z } from 'zod';
import { paginationQuerySchema } from '../../utils/pagination.js';
import { emailSchema, opaqueTokenSchema, personNameSchema, uuidSchema } from '../../validators/common.js';
import { ASSIGNABLE_ROLES } from '../rbac/permissions.js';

export const createInvitationSchema = z
  .object({
    email: emailSchema,
    role: z.enum(ASSIGNABLE_ROLES),
    teamIds: z.array(uuidSchema).max(20).default([]),
  })
  .strict();
export type CreateInvitationInput = z.infer<typeof createInvitationSchema>;

export const listInvitationsQuerySchema = paginationQuerySchema.extend({
  status: z.enum(['pending', 'accepted', 'revoked', 'expired']).optional(),
});
export type ListInvitationsQuery = z.infer<typeof listInvitationsQuerySchema>;

export const invitationIdParamSchema = z.object({ invitationId: uuidSchema });

export const previewInvitationSchema = z.object({ token: opaqueTokenSchema }).strict();

/**
 * Existing account: `password` is that account's current password (proves ownership).
 * New account: firstName, lastName and a policy-compliant `password` are required.
 */
export const acceptInvitationSchema = z
  .object({
    token: opaqueTokenSchema,
    password: z.string().min(1, 'Required').max(128),
    firstName: personNameSchema.optional(),
    lastName: personNameSchema.optional(),
  })
  .strict();
export type AcceptInvitationInput = z.infer<typeof acceptInvitationSchema>;
