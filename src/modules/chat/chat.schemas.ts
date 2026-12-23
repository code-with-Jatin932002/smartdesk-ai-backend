import { z } from 'zod';
import { paginationQuerySchema } from '../../utils/pagination.js';
import { TICKET_CATEGORIES, TICKET_PRIORITIES } from '../tickets/tickets.constants.js';

export const MAX_MESSAGE_CHARS = 2000;

// eslint-disable-next-line no-control-regex
const stripControl = (s: string) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
const messageText = z.string().transform(stripControl).pipe(z.string().trim().min(1).max(MAX_MESSAGE_CHARS));

export const conversationIdParamSchema = z.object({ conversationId: z.uuid() });
export const messageParamSchema = z.object({ conversationId: z.uuid(), messageId: z.uuid() });

export const startConversationSchema = z.object({ message: messageText.optional() }).strict();
export const sendMessageSchema = z.object({ content: messageText }).strict();
export const renameConversationSchema = z.object({ title: z.string().trim().min(1).max(120) }).strict();
export const feedbackSchema = z.object({ helpful: z.boolean() }).strict();

export const listConversationsQuerySchema = paginationQuerySchema
  .extend({ status: z.enum(['ACTIVE', 'RESOLVED', 'ESCALATED', 'CLOSED']).optional() })
  .strict();

/** Creating a ticket from a conversation ALWAYS requires an explicit confirmation from the user. */
export const createTicketFromConversationSchema = z
  .object({
    confirm: z.literal(true, { message: 'Ticket creation must be explicitly confirmed' }),
    subject: z.string().trim().min(5).max(200).optional(),
    description: z.string().trim().min(10).max(8000).optional(),
    category: z.enum(TICKET_CATEGORIES).optional(),
    priority: z.enum(TICKET_PRIORITIES).optional(),
  })
  .strict();

export const usageQuerySchema = z
  .object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() })
  .strict()
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: '"from" must be before "to"' });

export type StartConversationInput = z.infer<typeof startConversationSchema>;
export type SendMessageInput = z.infer<typeof sendMessageSchema>;
export type ListConversationsQuery = z.infer<typeof listConversationsQuerySchema>;
export type CreateTicketFromConversationInput = z.infer<typeof createTicketFromConversationSchema>;
export type UsageQuery = z.infer<typeof usageQuerySchema>;
