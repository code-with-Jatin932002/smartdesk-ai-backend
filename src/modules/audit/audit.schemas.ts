import { z } from 'zod';
import { paginationQuerySchema } from '../../utils/pagination.js';
import { dateRangeQuerySchema } from '../../utils/filtering.js';
import { uuidSchema } from '../../validators/common.js';
import { AUDIT_ACTIONS } from './audit.service.js';

export const listAuditLogsQuerySchema = paginationQuerySchema
  .extend({
    action: z.enum(AUDIT_ACTIONS).optional(),
    actorUserId: uuidSchema.optional(),
    targetId: z.string().max(64).optional(),
  })
  .and(dateRangeQuerySchema);
export type ListAuditLogsQuery = z.infer<typeof listAuditLogsQuerySchema>;

export const listPlatformAuditLogsQuerySchema = paginationQuerySchema
  .extend({
    action: z.enum(AUDIT_ACTIONS).optional(),
    actorUserId: uuidSchema.optional(),
    organizationId: uuidSchema.optional(),
  })
  .and(dateRangeQuerySchema);
export type ListPlatformAuditLogsQuery = z.infer<typeof listPlatformAuditLogsQuerySchema>;
