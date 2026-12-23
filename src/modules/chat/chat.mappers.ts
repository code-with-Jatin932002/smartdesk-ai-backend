import type { Prisma } from '../../generated/prisma/client.js';
import { formatTicketNumber } from '../tickets/tickets.constants.js';

export interface Citation {
  articleId: string;
  title: string;
  chunkId: string;
  score: number;
}

/** Stored in message.metadata; only the user-facing subset is returned by the API. */
export interface AssistantMeta {
  grounded: boolean;
  needsMoreInfo: boolean;
  followUpQuestion: string | null;
  askedIfResolved: boolean;
  suggestTicket: boolean;
  ticketDraft: { subject: string; description: string; category: string; priority: string } | null;
  degraded?: 'retrieval_unavailable' | 'chat_unavailable' | 'invalid_output' | null;
  blocked?: 'leak' | null;
  provider?: string;
  model?: string;
  ticketId?: string;
}

type MessageRow = { id: string; role: 'USER' | 'ASSISTANT'; content: string; citations: Prisma.JsonValue; metadata: Prisma.JsonValue; helpful: boolean | null; createdAt: Date };

export function toMessageDto(m: MessageRow) {
  if (m.role === 'USER') return { id: m.id, role: m.role, content: m.content, createdAt: m.createdAt };
  const meta = (m.metadata ?? {}) as Partial<AssistantMeta>;
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    citations: ((m.citations ?? []) as unknown as Citation[]).map(({ articleId, title }) => ({ articleId, title })),
    grounded: meta.grounded ?? false,
    needsMoreInfo: meta.needsMoreInfo ?? false,
    followUpQuestion: meta.followUpQuestion ?? null,
    askedIfResolved: meta.askedIfResolved ?? false,
    suggestTicket: meta.suggestTicket ?? false,
    ticketDraft: meta.ticketDraft ?? null,
    degraded: meta.degraded ?? null,
    ticketId: meta.ticketId ?? null,
    helpful: m.helpful,
    createdAt: m.createdAt,
  };
}

type ConversationRow = {
  id: string;
  title: string;
  status: string;
  ticketId: string | null;
  ticket?: { id: string; number: number; status: string } | null;
  lastMessageAt: Date;
  createdAt: Date;
};

export function toConversationDto(c: ConversationRow) {
  return {
    id: c.id,
    title: c.title,
    status: c.status,
    ticket: c.ticket ? { id: c.ticket.id, ticketNumber: formatTicketNumber(c.ticket.number), status: c.ticket.status } : null,
    lastMessageAt: c.lastMessageAt,
    createdAt: c.createdAt,
  };
}
