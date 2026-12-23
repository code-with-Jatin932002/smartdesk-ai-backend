import { config } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { createTaskQueue, type TaskQueue } from '../../jobs/task-queue.js';
import { getEmbeddingProvider } from '../../services/ai/ai.registry.js';
import { assertWithinBudget, embedTexts } from '../../services/ai/ai.service.js';
import { AiError } from '../../services/ai/types.js';
import { tenantDb } from '../../services/tenant-db.js';
import { AppError } from '../../utils/app-error.js';
import type { TenantAuthContext } from '../../types/auth.js';
import { contentHash } from '../kb/kb-text.js';
import { table, toVectorLiteral } from '../kb/kb-vector-store.js';
import type { QueryEmbedding } from '../kb/kb-retrieval.js';
import { resolveTicketScope, ticketScopeToWhere } from '../rbac/ticket-access.policy.js';
import { teamIdsFor } from '../tickets/ticket-access.js';
import { formatTicketNumber } from '../tickets/tickets.constants.js';

/**
 * "Similar previously resolved tickets": resolved tickets are embedded (subject +
 * description + resolution) in the background. Raw SQL below always filters by
 * organizationId; results are additionally filtered by the CALLER's ticket visibility.
 */

export interface SimilarTicket {
  ref: string; // T1, T2 ...
  ticketId: string;
  ticketNumber: string;
  subject: string;
  category: string;
  resolution: string;
  resolvedAt: Date | null;
  score: number;
}

interface EmbedJob {
  organizationId: string;
  ticketId: string;
}

const embeddingText = (t: { subject: string; description: string; resolution: string }) =>
  `${t.subject}\n\n${t.description.slice(0, 3000)}\n\nResolution: ${t.resolution.slice(0, 2000)}`;

async function processEmbedJob({ organizationId, ticketId }: EmbedJob): Promise<void> {
  const t = await prisma.ticket.findFirst({ where: { id: ticketId, organizationId }, select: { subject: true, description: true, resolution: true, status: true } });
  if (!t || !t.resolution || !['RESOLVED', 'CLOSED'].includes(t.status)) {
    await prisma.ticketEmbedding.deleteMany({ where: { ticketId, organizationId } });
    return;
  }
  const provider = getEmbeddingProvider();
  if (!provider) return;
  const text = embeddingText({ ...t, resolution: t.resolution });
  const hash = contentHash([provider.model, text]);
  const existing = await prisma.ticketEmbedding.findFirst({ where: { ticketId, organizationId }, select: { contentHash: true, embeddingModel: true } });
  if (existing?.contentHash === hash && existing.embeddingModel === provider.model) return;

  await assertWithinBudget(organizationId);
  const { vectors, model } = await embedTexts({ organizationId, membershipId: null, operation: 'embed_ticket' }, [text], 'RETRIEVAL_DOCUMENT');
  const vec = toVectorLiteral(vectors[0]!);
  await prisma.$executeRaw`
    INSERT INTO ${table('ticket_embeddings')} ("ticketId", "organizationId", "embedding", "embeddingModel", "contentHash", "createdAt", "updatedAt")
    VALUES (${ticketId}::uuid, ${organizationId}::uuid, ${vec}::public.vector, ${model}, ${hash}, now(), now())
    ON CONFLICT ("ticketId") DO UPDATE SET "embedding" = EXCLUDED."embedding", "embeddingModel" = EXCLUDED."embeddingModel", "contentHash" = EXCLUDED."contentHash", "updatedAt" = now()`;
}

let queue: TaskQueue<EmbedJob> | undefined;
export function ticketEmbeddingQueue(): TaskQueue<EmbedJob> {
  queue ??= createTaskQueue<EmbedJob>(
    'ticket-embedding',
    async (job, ctx) => {
      try {
        await processEmbedJob(job);
      } catch (err) {
        const retry = err instanceof AiError && err.retryable && ctx.attempt < ctx.maxAttempts;
        logger.warn({ ticketId: job.ticketId, attempt: ctx.attempt, retry, err: err instanceof Error ? err.message : err }, 'ticket embedding failed');
        if (retry) throw err;
      }
    },
    { attempts: 3, backoffMs: config.isTest ? 20 : 10_000, concurrency: 2 },
  );
  return queue;
}

/** Called after a ticket is resolved/reopened/closed. No-op when embeddings are not configured. */
export async function syncTicketEmbedding(organizationId: string, ticketId: string): Promise<void> {
  if (!getEmbeddingProvider()) return;
  await ticketEmbeddingQueue().enqueue({ organizationId, ticketId });
}

/** Backfill for tickets resolved before this feature (or after a model change). */
export async function enqueueResolvedTicketBackfill(organizationId: string): Promise<number> {
  if (!getEmbeddingProvider()) throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Similar-ticket search is not configured');
  const tickets = await prisma.ticket.findMany({
    where: { organizationId, status: { in: ['RESOLVED', 'CLOSED'] }, resolution: { not: null } },
    select: { id: true },
    take: 20_000,
  });
  for (const t of tickets) await ticketEmbeddingQueue().enqueue({ organizationId, ticketId: t.id });
  return tickets.length;
}

export async function findSimilarResolvedTickets(
  auth: TenantAuthContext,
  ticketId: string,
  query: QueryEmbedding,
  opts: { limit?: number; minScore?: number } = {},
): Promise<SimilarTicket[]> {
  const limit = opts.limit ?? 5;
  const minScore = opts.minScore ?? config.kb.minScore;
  const vec = toVectorLiteral(query.vector);
  const candidates = await prisma.$queryRaw<{ ticketId: string; score: number | string }[]>`
    SELECT e."ticketId", 1 - (e."embedding" OPERATOR(public.<=>) ${vec}::public.vector) AS "score"
    FROM ${table('ticket_embeddings')} e
    JOIN ${table('tickets')} t ON t."id" = e."ticketId" AND t."organizationId" = e."organizationId"
    WHERE e."organizationId" = ${auth.organizationId}::uuid
      AND t."organizationId" = ${auth.organizationId}::uuid
      AND e."ticketId" <> ${ticketId}::uuid
      AND e."embeddingModel" = ${query.model}
      AND t."status"::text IN ('RESOLVED', 'CLOSED')
      AND t."resolution" IS NOT NULL
      AND e."embedding" IS NOT NULL
    ORDER BY e."embedding" OPERATOR(public.<=>) ${vec}::public.vector
    LIMIT ${limit * 6}`;
  const scored = candidates.map((c) => ({ ticketId: c.ticketId, score: Number(c.score) })).filter((c) => c.score >= minScore);
  if (scored.length === 0) return [];

  // Only tickets the caller is allowed to see may inform (or be cited in) the answer.
  const scope = resolveTicketScope(auth, await teamIdsFor(auth));
  const visible = await tenantDb(auth.organizationId).ticket.findMany({
    where: { AND: [{ id: { in: scored.map((c) => c.ticketId) } }, ticketScopeToWhere(scope)] },
    select: { id: true, number: true, subject: true, category: true, resolution: true, resolvedAt: true },
  });
  const byId = new Map(visible.map((v) => [v.id, v]));
  const out: SimilarTicket[] = [];
  for (const c of scored) {
    const t = byId.get(c.ticketId);
    if (!t?.resolution) continue;
    out.push({
      ref: `T${out.length + 1}`,
      ticketId: t.id,
      ticketNumber: formatTicketNumber(t.number),
      subject: t.subject,
      category: t.category,
      resolution: t.resolution.slice(0, 1500),
      resolvedAt: t.resolvedAt,
      score: Math.round(c.score * 1000) / 1000,
    });
    if (out.length >= limit) break;
  }
  return out;
}
