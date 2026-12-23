import { config } from '../../config/index.js';
import { prisma } from '../../config/prisma.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { TxClient } from '../../utils/transaction.js';

/**
 * pgvector access. Prisma cannot express vector columns, so this module uses raw SQL –
 * which BYPASSES the tenantDb extension. Every statement here therefore filters on
 * organizationId explicitly; keep it that way (covered by the tenant-isolation tests).
 */

const SCHEMA_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export type TableName =
  | 'kb_chunks'
  | 'kb_articles'
  | 'tickets'
  | 'ticket_embeddings'
  | 'ticket_activities'
  | 'ticket_comments'
  | 'sla_events'
  | 'memberships'
  | 'users'
  | 'organizations'
  | 'ai_usage'
  | 'conversations'
  | 'conversation_messages'
  | 'ticket_ai_insights'
  | 'teams'
  | 'notifications';

/** Schema-qualified table reference for raw SQL (raw SQL bypasses tenantDb: always filter by organization). */
export function table(name: TableName): Prisma.Sql {
  const schema = config.db.schema;
  if (!SCHEMA_RE.test(schema)) throw new Error('Invalid DB schema name');
  return Prisma.raw(`"${schema}"."${name}"`);
}

export function toVectorLiteral(v: number[]): string {
  if (!v.every((x) => Number.isFinite(x))) throw new Error('Embedding contains non-finite values');
  return `[${v.join(',')}]`;
}

export interface ChunkRow {
  content: string;
  tokenCount: number;
  embedding: number[];
}

export async function replaceArticleChunks(tx: TxClient, organizationId: string, articleId: string, chunks: ChunkRow[]): Promise<void> {
  await tx.$executeRaw`DELETE FROM ${table('kb_chunks')} WHERE "organizationId" = ${organizationId}::uuid AND "articleId" = ${articleId}::uuid`;
  const BATCH = 200;
  for (let i = 0; i < chunks.length; i += BATCH) {
    const rows = chunks.slice(i, i + BATCH).map(
      (c, j) =>
        Prisma.sql`(gen_random_uuid(), ${organizationId}::uuid, ${articleId}::uuid, ${i + j}, ${c.content}, ${c.tokenCount}, ${toVectorLiteral(c.embedding)}::public.vector)`,
    );
    await tx.$executeRaw`INSERT INTO ${table('kb_chunks')} ("id", "organizationId", "articleId", "chunkIndex", "content", "tokenCount", "embedding") VALUES ${Prisma.join(rows)}`;
  }
}

export async function deleteArticleChunks(tx: TxClient, organizationId: string, articleId: string): Promise<void> {
  await tx.$executeRaw`DELETE FROM ${table('kb_chunks')} WHERE "organizationId" = ${organizationId}::uuid AND "articleId" = ${articleId}::uuid`;
}

export interface SimilarChunk {
  chunkId: string;
  articleId: string;
  chunkIndex: number;
  content: string;
  title: string;
  score: number;
}

export interface SimilaritySearch {
  organizationId: string;
  embedding: number[];
  embeddingModel: string;
  audiences: string[];
  statuses: string[];
  limit: number;
}

/** Cosine similarity search over ONE organization's indexed, visible articles. */
export async function searchSimilarChunks(q: SimilaritySearch): Promise<SimilarChunk[]> {
  const vec = toVectorLiteral(q.embedding);
  const rows = await prisma.$queryRaw<(Omit<SimilarChunk, 'score'> & { score: number | string })[]>`
    SELECT c."id" AS "chunkId", c."articleId", c."chunkIndex", c."content", a."title",
           1 - (c."embedding" OPERATOR(public.<=>) ${vec}::public.vector) AS "score"
    FROM ${table('kb_chunks')} c
    JOIN ${table('kb_articles')} a ON a."id" = c."articleId" AND a."organizationId" = c."organizationId"
    WHERE c."organizationId" = ${q.organizationId}::uuid
      AND a."organizationId" = ${q.organizationId}::uuid
      AND a."status"::text = ANY(${q.statuses}::text[])
      AND a."audience"::text = ANY(${q.audiences}::text[])
      AND a."indexStatus"::text = 'INDEXED'
      AND a."embeddingModel" = ${q.embeddingModel}
      AND c."embedding" IS NOT NULL
    ORDER BY c."embedding" OPERATOR(public.<=>) ${vec}::public.vector
    LIMIT ${q.limit}`;
  return rows.map((r) => ({ ...r, score: Number(r.score) }));
}
