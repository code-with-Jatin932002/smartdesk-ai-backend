import { z } from 'zod';
import { dateRangeQuerySchema, searchQuerySchema, sortQuerySchema } from '../../utils/filtering.js';
import { paginationQuerySchema } from '../../utils/pagination.js';
import { uuidSchema } from '../../validators/common.js';
import { TICKET_CATEGORIES, TICKET_PRIORITIES, TICKET_STATUSES } from './tickets.constants.js';

const subject = z.string().trim().min(5, 'Subject must be at least 5 characters').max(200);
const description = z.string().trim().min(10, 'Please describe the issue (at least 10 characters)').max(10_000);

export const createTicketSchema = z
  .object({
    subject,
    description,
    category: z.enum(TICKET_CATEGORIES),
    priority: z.enum(TICKET_PRIORITIES).default('MEDIUM'),
  })
  .strict();
export type CreateTicketInput = z.infer<typeof createTicketSchema>;

export const updateTicketSchema = z
  .object({
    subject: subject.optional(),
    description: description.optional(),
    category: z.enum(TICKET_CATEGORIES).optional(),
    priority: z.enum(TICKET_PRIORITIES).optional(),
    /** Admin override of the SLA due date; null restores the SLA-computed value. */
    dueAt: z.coerce.date().nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one field to update' });
export type UpdateTicketInput = z.infer<typeof updateTicketSchema>;

export const assignTicketSchema = z
  .object({
    assigneeMembershipId: uuidSchema.nullable().optional(),
    teamId: uuidSchema.nullable().optional(),
  })
  .strict()
  .refine((v) => v.assigneeMembershipId !== undefined || v.teamId !== undefined, {
    message: 'Provide assigneeMembershipId and/or teamId',
  });
export type AssignTicketInput = z.infer<typeof assignTicketSchema>;

export const changeStatusSchema = z
  .object({
    status: z.enum(['OPEN', 'IN_PROGRESS', 'PENDING', 'CLOSED']),
    note: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();
export type ChangeStatusInput = z.infer<typeof changeStatusSchema>;

export const resolveTicketSchema = z
  .object({ resolution: z.string().trim().min(10, 'Describe the resolution (at least 10 characters)').max(5000) })
  .strict();
export type ResolveTicketInput = z.infer<typeof resolveTicketSchema>;

export const reopenTicketSchema = z
  .object({ reason: z.string().trim().min(5, 'Tell us why the issue is not resolved (at least 5 characters)').max(2000) })
  .strict();
export type ReopenTicketInput = z.infer<typeof reopenTicketSchema>;

export const createCommentSchema = z
  .object({
    body: z.string().trim().min(1, 'Comment cannot be empty').max(10_000),
    isInternal: z.boolean().default(false),
  })
  .strict();
export type CreateCommentInput = z.infer<typeof createCommentSchema>;

/** multipart text fields of the attachment upload */
export const uploadAttachmentFieldsSchema = z
  .object({
    commentId: uuidSchema.optional(),
    isInternal: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
  })
  .strict();
export type UploadAttachmentFields = z.infer<typeof uploadAttachmentFieldsSchema>;

export const ticketIdParamSchema = z.object({ ticketId: uuidSchema });
export const attachmentParamSchema = z.object({ ticketId: uuidSchema, attachmentId: uuidSchema });

const csvEnum = <const T extends readonly [string, ...string[]]>(values: T) =>
  z
    .string()
    .transform((s) => [...new Set(s.split(',').map((v) => v.trim()).filter(Boolean))])
    .pipe(z.array(z.enum(values)).min(1));

const boolQuery = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();

export const listTicketsQuerySchema = paginationQuerySchema
  .extend(searchQuerySchema.shape)
  .extend(sortQuerySchema(['createdAt', 'updatedAt', 'lastActivityAt', 'priority', 'dueAt', 'number', 'status'] as const, 'createdAt').shape)
  .extend({
    status: csvEnum(TICKET_STATUSES).optional(),
    priority: csvEnum(TICKET_PRIORITIES).optional(),
    category: csvEnum(TICKET_CATEGORIES).optional(),
    /** uuid, "me" or "none" */
    assignee: z.union([uuidSchema, z.enum(['me', 'none'])]).optional(),
    /** uuid or "none" */
    team: z.union([uuidSchema, z.enum(['none'])]).optional(),
    /** uuid or "me" */
    requester: z.union([uuidSchema, z.enum(['me'])]).optional(),
    overdue: boolQuery,
    slaBreached: boolQuery,
  })
  .and(dateRangeQuerySchema);
export type ListTicketsQuery = z.infer<typeof listTicketsQuerySchema>;

export const listSubResourceQuerySchema = paginationQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListSubResourceQuery = z.infer<typeof listSubResourceQuerySchema>;
