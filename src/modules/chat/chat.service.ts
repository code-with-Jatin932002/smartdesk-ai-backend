import { config } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { TicketCategory, TicketPriority } from '../../generated/prisma/enums.js';
import { assertWithinBudget, chatComplete } from '../../services/ai/ai.service.js';
import { AiError } from '../../services/ai/types.js';
import { tenantDb } from '../../services/tenant-db.js';
import type { RequestMeta, TenantAuthContext } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import { paginate } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { recordAudit } from '../audit/audit.service.js';
import { retrieveRelevantChunks, type RetrievedChunk } from '../kb/kb-retrieval.js';
import { normalizeSettings } from '../organizations/organization-settings.js';
import { formatTicketNumber } from '../tickets/tickets.constants.js';
import { createTicket } from '../tickets/tickets.service.js';
import {
  NO_ANSWER_REPLY,
  SAFE_LEAK_REPLY,
  UNAVAILABLE_REPLY,
  buildMessages,
  buildSystemPrompt,
  detectLeak,
  newCanary,
  parseModelOutput,
  type HistoryTurn,
} from './chat-prompt.js';
import { toConversationDto, toMessageDto, type AssistantMeta, type Citation } from './chat.mappers.js';
import type { CreateTicketFromConversationInput, ListConversationsQuery } from './chat.schemas.js';

const HISTORY_MESSAGES = 10;
/** After this many assistant turns without resolution, always offer a ticket. */
const OFFER_TICKET_AFTER_TURNS = 4;

const ticketSummary = { select: { id: true, number: true, status: true } } as const;

/** Conversations are private to their owner – other users (admins included) get 404. */
async function loadOwnConversation(auth: TenantAuthContext, conversationId: string) {
  const c = await tenantDb(auth.organizationId).conversation.findFirst({
    where: { id: conversationId, membershipId: auth.membershipId },
    include: { ticket: ticketSummary },
  });
  if (!c) throw AppError.notFound('Conversation not found');
  return c;
}

async function assertChatbotEnabled(organizationId: string) {
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { settings: true } });
  if (!normalizeSettings(org.settings).ai.chatbotEnabled) throw AppError.forbidden('The AI assistant is disabled for your organization');
}

// One reply generation per conversation at a time (per instance).
const inFlight = new Set<string>();

export async function listConversations(auth: TenantAuthContext, q: ListConversationsQuery) {
  const db = tenantDb(auth.organizationId);
  const where = { membershipId: auth.membershipId, ...(q.status ? { status: q.status } : {}) };
  const { items, meta } = await paginate(
    q,
    (p) => db.conversation.findMany({ where, include: { ticket: ticketSummary }, orderBy: [{ lastMessageAt: 'desc' }, { id: 'asc' }], ...p }),
    () => db.conversation.count({ where }),
  );
  return { items: items.map(toConversationDto), meta };
}

export async function getConversation(auth: TenantAuthContext, conversationId: string) {
  const c = await loadOwnConversation(auth, conversationId);
  const messages = await tenantDb(auth.organizationId).conversationMessage.findMany({
    where: { conversationId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 500,
  });
  return { ...toConversationDto(c), messages: messages.map(toMessageDto) };
}

export async function startConversation(auth: TenantAuthContext, firstMessage?: string) {
  await assertChatbotEnabled(auth.organizationId);
  const c = await prisma.conversation.create({
    data: { organizationId: auth.organizationId, membershipId: auth.membershipId },
    include: { ticket: ticketSummary },
  });
  if (!firstMessage) return { conversation: toConversationDto(c), messages: [] };
  const turn = await sendMessage(auth, c.id, firstMessage);
  return { conversation: turn.conversation, messages: [turn.userMessage, turn.assistantMessage] };
}

function retrievalQuery(history: HistoryTurn[], message: string): string {
  // Include the previous user message so short follow-ups ("still not working") keep their topic.
  const prevUser = [...history].reverse().find((h) => h.role === 'USER');
  return (prevUser ? `${prevUser.content}\n${message}` : message).slice(0, 2000);
}

function citationsFor(sources: string[], chunks: RetrievedChunk[]): Citation[] {
  const byRef = new Map(chunks.map((c) => [c.ref, c]));
  const seen = new Set<string>();
  const out: Citation[] = [];
  for (const ref of sources) {
    const c = byRef.get(ref.trim()); // ids the model invented are dropped
    if (!c || seen.has(c.articleId)) continue;
    seen.add(c.articleId);
    out.push({ articleId: c.articleId, title: c.title, chunkId: c.chunkId, score: Math.round(c.score * 1000) / 1000 });
  }
  return out;
}

export async function sendMessage(auth: TenantAuthContext, conversationId: string, content: string) {
  const conversation = await loadOwnConversation(auth, conversationId);
  if (conversation.status === 'CLOSED') throw AppError.badRequest('This conversation is closed. Start a new conversation.');
  await assertChatbotEnabled(auth.organizationId);
  await assertWithinBudget(auth.organizationId);
  if (inFlight.has(conversationId)) throw AppError.conflict('A reply is already being generated for this conversation');
  inFlight.add(conversationId);

  try {
    const db = tenantDb(auth.organizationId);
    const recent = await db.conversationMessage.findMany({
      where: { conversationId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: HISTORY_MESSAGES,
      select: { role: true, content: true },
    });
    const history: HistoryTurn[] = recent.reverse();
    const assistantTurns = await db.conversationMessage.count({ where: { conversationId, role: 'ASSISTANT' } });

    const userMessage = await prisma.conversationMessage.create({
      data: { organizationId: auth.organizationId, conversationId, role: 'USER', content },
    });

    // 1. Retrieve organization-scoped context (degrades to "no context" if embeddings fail).
    let chunks: RetrievedChunk[] = [];
    let degraded: AssistantMeta['degraded'] = null;
    try {
      chunks = await retrieveRelevantChunks(auth, retrievalQuery(history, content));
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 429) throw err;
      degraded = 'retrieval_unavailable';
      logger.warn({ code: err instanceof AiError ? err.code : 'unknown' }, 'retrieval failed; answering without knowledge base');
    }

    // 2. Generate.
    const [org, user] = await Promise.all([
      prisma.organization.findUniqueOrThrow({ where: { id: auth.organizationId }, select: { name: true } }),
      prisma.user.findUniqueOrThrow({ where: { id: auth.userId }, select: { firstName: true } }),
    ]);
    const canary = newCanary();
    const messages = buildMessages(buildSystemPrompt(org.name, canary, user.firstName), history, chunks, content);

    let answer: string;
    let meta: AssistantMeta;
    let citations: Citation[] = [];
    try {
      const result = await chatComplete(
        { organizationId: auth.organizationId, membershipId: auth.membershipId, operation: 'chat' },
        { messages, maxTokens: config.ai.chatMaxTokens, temperature: 0.2, json: true },
      );
      const parsed = parseModelOutput(result.content);
      if (!parsed) {
        answer = NO_ANSWER_REPLY;
        meta = { grounded: false, needsMoreInfo: false, followUpQuestion: null, askedIfResolved: false, suggestTicket: true, ticketDraft: null, degraded: 'invalid_output' };
      } else if (detectLeak(`${parsed.answer}\n${parsed.followUpQuestion ?? ''}\n${JSON.stringify(parsed.ticketDraft ?? {})}`, canary)) {
        logger.warn({ conversationId }, 'assistant output blocked: possible prompt/secret leak');
        answer = SAFE_LEAK_REPLY;
        meta = { grounded: false, needsMoreInfo: false, followUpQuestion: null, askedIfResolved: false, suggestTicket: false, ticketDraft: null, blocked: 'leak', degraded };
      } else {
        citations = citationsFor(parsed.sources, chunks);
        answer = parsed.answer;
        meta = {
          grounded: citations.length > 0,
          needsMoreInfo: parsed.needsMoreInfo,
          followUpQuestion: parsed.followUpQuestion,
          askedIfResolved: parsed.askedIfResolved,
          suggestTicket: parsed.suggestTicket || assistantTurns + 1 >= OFFER_TICKET_AFTER_TURNS,
          ticketDraft: parsed.ticketDraft,
          degraded,
        };
      }
      meta.provider = result.provider;
      meta.model = result.model;
    } catch (err) {
      if (!(err instanceof AiError)) throw err;
      logger.warn({ code: err.code }, 'chat generation failed');
      answer = UNAVAILABLE_REPLY;
      meta = { grounded: false, needsMoreInfo: false, followUpQuestion: null, askedIfResolved: false, suggestTicket: true, ticketDraft: null, degraded: 'chat_unavailable' };
    }

    // 3. Persist the turn.
    const assistantMessage = await withTransaction(async (tx) => {
      const m = await tx.conversationMessage.create({
        data: {
          organizationId: auth.organizationId,
          conversationId,
          role: 'ASSISTANT',
          content: answer,
          citations: citations as unknown as Prisma.InputJsonArray,
          metadata: meta as unknown as Prisma.InputJsonObject,
        },
      });
      await tx.conversation.update({
        where: { id: conversationId },
        data: {
          lastMessageAt: m.createdAt,
          ...(conversation.status === 'RESOLVED' ? { status: 'ACTIVE' } : {}),
          ...(conversation.title === 'New conversation' ? { title: content.replace(/\s+/g, ' ').slice(0, 80) } : {}),
        },
      });
      return m;
    });

    const updated = await loadOwnConversation(auth, conversationId);
    return { conversation: toConversationDto(updated), userMessage: toMessageDto(userMessage), assistantMessage: toMessageDto(assistantMessage) };
  } finally {
    inFlight.delete(conversationId);
  }
}

export async function renameConversation(auth: TenantAuthContext, conversationId: string, title: string) {
  await loadOwnConversation(auth, conversationId);
  await prisma.conversation.update({ where: { id: conversationId }, data: { title } });
  return toConversationDto(await loadOwnConversation(auth, conversationId));
}

export async function setConversationStatus(auth: TenantAuthContext, conversationId: string, status: 'RESOLVED' | 'CLOSED') {
  const c = await loadOwnConversation(auth, conversationId);
  if (c.status === 'CLOSED') throw AppError.badRequest('This conversation is already closed');
  await prisma.conversation.update({ where: { id: conversationId }, data: { status } });
  return toConversationDto(await loadOwnConversation(auth, conversationId));
}

export async function giveFeedback(auth: TenantAuthContext, conversationId: string, messageId: string, helpful: boolean) {
  await loadOwnConversation(auth, conversationId);
  const res = await tenantDb(auth.organizationId).conversationMessage.updateMany({
    where: { id: messageId, conversationId, role: 'ASSISTANT' },
    data: { helpful, feedbackAt: new Date() },
  });
  if (res.count === 0) throw AppError.notFound('Message not found');
}

/**
 * Creates a support ticket from the conversation – ONLY when the user explicitly confirms
 * (schema requires confirm: true). The assistant itself can never create tickets.
 */
export async function createTicketFromConversation(auth: TenantAuthContext, conversationId: string, input: CreateTicketFromConversationInput, meta: RequestMeta) {
  const conversation = await loadOwnConversation(auth, conversationId);
  if (conversation.ticketId) throw AppError.conflict(`A ticket was already created from this conversation (${formatTicketNumber(conversation.ticket!.number)})`);

  const db = tenantDb(auth.organizationId);
  const messages = await db.conversationMessage.findMany({ where: { conversationId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 200 });
  if (!messages.some((m) => m.role === 'USER')) throw AppError.badRequest('Describe your issue to the assistant before creating a ticket');

  const lastDraft = [...messages]
    .reverse()
    .map((m) => (m.metadata as Partial<AssistantMeta> | null)?.ticketDraft)
    .find((d) => d);
  const firstUser = messages.find((m) => m.role === 'USER')!.content;

  // Claim the conversation first so concurrent confirmations cannot create two tickets.
  const claim = await db.conversation.updateMany({ where: { id: conversationId, membershipId: auth.membershipId, ticketId: null, status: { not: 'ESCALATED' } }, data: { status: 'ESCALATED' } });
  if (claim.count === 0) throw AppError.conflict('A ticket is already being created from this conversation');

  try {
    const transcript = messages
      .map((m) => `${m.role === 'USER' ? 'Employee' : 'SmartDesk AI'}: ${m.content}`)
      .join('\n\n')
      .slice(-6000);
    const base = input.description ?? lastDraft?.description ?? firstUser;
    const description = `${base}\n\n---\nConversation with SmartDesk AI:\n\n${transcript}`.slice(0, 10_000).padEnd(10, '.');
    const subjectSource = input.subject ?? lastDraft?.subject ?? (conversation.title !== 'New conversation' ? conversation.title : firstUser);
    const subject = subjectSource.replace(/\s+/g, ' ').trim().slice(0, 200).padEnd(5, '.');

    const ticket = await createTicket(auth, {
      subject,
      description,
      category: input.category ?? (lastDraft?.category as TicketCategory | undefined) ?? 'OTHER',
      priority: input.priority ?? (lastDraft?.priority as TicketPriority | undefined) ?? 'MEDIUM',
    });

    await withTransaction(async (tx) => {
      await tx.conversation.update({ where: { id: conversationId }, data: { ticketId: ticket.id, lastMessageAt: new Date() } });
      await tx.conversationMessage.create({
        data: {
          organizationId: auth.organizationId,
          conversationId,
          role: 'ASSISTANT',
          content: `I've created ticket ${ticket.ticketNumber} for you. The IT team will follow up there.`,
          metadata: { grounded: false, suggestTicket: false, ticketId: ticket.id },
        },
      });
      await recordAudit(tx, {
        action: 'chat.ticket_created',
        organizationId: auth.organizationId,
        actorUserId: auth.userId,
        targetType: 'ticket',
        targetId: ticket.id,
        metadata: { conversationId },
        meta,
      });
    });
    return { ticket, conversation: toConversationDto(await loadOwnConversation(auth, conversationId)) };
  } catch (err) {
    await db.conversation.updateMany({ where: { id: conversationId, ticketId: null }, data: { status: conversation.status } });
    throw err;
  }
}

// ───────────────────────── Usage (admins) ─────────────────────────

export async function usageSummary(auth: TenantAuthContext, from?: Date, to?: Date) {
  const createdAt = { gte: from ?? new Date(Date.now() - 30 * 86_400_000), ...(to ? { lte: to } : {}) };
  const where = { organizationId: auth.organizationId, createdAt };
  const [byOperation, conversations, messages] = await Promise.all([
    prisma.aiUsage.groupBy({
      by: ['operation', 'provider', 'model', 'success'],
      where,
      _sum: { promptTokens: true, completionTokens: true, totalTokens: true },
      _count: { _all: true },
      _avg: { latencyMs: true },
    }),
    prisma.conversation.groupBy({ by: ['status'], where, _count: { _all: true } }),
    prisma.conversationMessage.groupBy({ by: ['helpful'], where: { ...where, role: 'ASSISTANT' }, _count: { _all: true } }),
  ]);
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  const today = await prisma.aiUsage.aggregate({ where: { organizationId: auth.organizationId, createdAt: { gte: since } }, _sum: { totalTokens: true } });
  return {
    period: { from: createdAt.gte, to: to ?? new Date() },
    calls: byOperation.map((g) => ({
      operation: g.operation,
      provider: g.provider,
      model: g.model,
      success: g.success,
      count: g._count._all,
      promptTokens: g._sum.promptTokens ?? 0,
      completionTokens: g._sum.completionTokens ?? 0,
      totalTokens: g._sum.totalTokens ?? 0,
      avgLatencyMs: Math.round(g._avg.latencyMs ?? 0),
    })),
    conversations: Object.fromEntries(conversations.map((g) => [g.status, g._count._all])),
    feedback: {
      helpful: messages.find((m) => m.helpful === true)?._count._all ?? 0,
      notHelpful: messages.find((m) => m.helpful === false)?._count._all ?? 0,
    },
    dailyBudget: { limit: config.ai.orgDailyTokenLimit, usedToday: today._sum.totalTokens ?? 0 },
  };
}
