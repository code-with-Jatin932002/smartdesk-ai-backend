import { config } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { createTaskQueue, type TaskContext, type TaskQueue } from '../../jobs/task-queue.js';
import { embedTexts, assertWithinBudget, requireEmbeddingProvider } from '../../services/ai/ai.service.js';
import { AiError } from '../../services/ai/types.js';
import { storage } from '../../services/storage/storage.service.js';
import { AppError } from '../../utils/app-error.js';
import { withTransaction } from '../../utils/transaction.js';
import { CHUNKER_VERSION, PermanentIndexingError, chunkText, cleanText, composeIndexText, contentHash, estimateTokenCount, extractDocumentText } from './kb-text.js';
import { deleteArticleChunks, replaceArticleChunks } from './kb-vector-store.js';

/**
 * RAG ingestion pipeline (runs in the background):
 *   upload/edit -> extract text -> clean -> chunk -> Gemini embeddings -> pgvector
 * Idempotent: an unchanged article (same text, model and chunker) is not re-embedded unless forced.
 * Stale-safe: results are only committed if the article version is still the one that was processed.
 */
export interface IndexJob {
  organizationId: string;
  articleId: string;
  force?: boolean;
}

async function readFile(key: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of storage.read(key)) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

function safeErrorMessage(err: unknown): string {
  if (err instanceof PermanentIndexingError) return err.message;
  if (err instanceof AppError) return err.message;
  if (err instanceof AiError) {
    if (err.code === 'AI_NOT_CONFIGURED') return 'Embedding provider is not configured';
    if (err.code === 'AI_REJECTED' || err.code === 'AI_BAD_RESPONSE') return 'The embedding service rejected the document';
    return 'The embedding service is temporarily unavailable';
  }
  return 'Unexpected error while indexing';
}

function isPermanent(err: unknown): boolean {
  if (err instanceof PermanentIndexingError || err instanceof AppError) return true;
  if (err instanceof AiError) return !err.retryable;
  return false;
}

export async function processIndexJob(job: IndexJob, ctx: TaskContext): Promise<void> {
  const { organizationId, articleId } = job;
  const article = await prisma.kbArticle.findFirst({ where: { id: articleId, organizationId } });
  if (!article || article.status === 'ARCHIVED') return;

  await prisma.kbArticle.updateMany({
    where: { id: articleId, organizationId, version: article.version },
    data: { indexStatus: 'PROCESSING', indexAttempts: ctx.attempt },
  });

  try {
    let content = article.content;
    if (article.sourceType === 'DOCUMENT' && !content) {
      if (!article.fileStorageKey || !article.fileMimeType) throw new PermanentIndexingError('The source document is missing');
      content = cleanText(await extractDocumentText(await readFile(article.fileStorageKey), article.fileMimeType));
      if (!content) throw new PermanentIndexingError('No extractable text found (scanned/image-only PDFs need OCR, which is not supported)');
      // Persist the extracted text so admins can review/correct it; does not bump the version.
      await prisma.kbArticle.updateMany({ where: { id: articleId, organizationId, version: article.version }, data: { content } });
    }

    const provider = requireEmbeddingProvider();
    const text = cleanText(composeIndexText(article.title, article.summary, content));
    const hash = contentHash([provider.model, provider.dimensions, CHUNKER_VERSION, config.kb.chunkSize, config.kb.chunkOverlap, text]);
    if (!job.force && hash === article.indexedContentHash && article.embeddingModel === provider.model && article.chunkCount > 0) {
      await prisma.kbArticle.updateMany({ where: { id: articleId, organizationId, version: article.version }, data: { indexStatus: 'INDEXED', indexError: null } });
      return;
    }

    const chunks = chunkText(text, config.kb.chunkSize, config.kb.chunkOverlap);
    if (chunks.length === 0) throw new PermanentIndexingError('The article has no content to index');
    if (chunks.length > config.kb.maxChunksPerDocument) {
      throw new PermanentIndexingError(`Document is too large to index (${chunks.length} chunks, limit ${config.kb.maxChunksPerDocument})`);
    }

    await assertWithinBudget(organizationId);
    // The title is prepended to every chunk embedding so short chunks keep their topic.
    const { vectors, model } = await embedTexts(
      { organizationId, membershipId: null, operation: 'embed_document' },
      chunks.map((c) => `${article.title}\n\n${c}`),
      'RETRIEVAL_DOCUMENT',
    );

    await withTransaction(async (tx) => {
      const claimed = await tx.kbArticle.updateMany({
        where: { id: articleId, organizationId, version: article.version, status: { not: 'ARCHIVED' } },
        data: { indexStatus: 'INDEXED', indexError: null, indexedAt: new Date(), indexedContentHash: hash, embeddingModel: model, chunkCount: chunks.length },
      });
      if (claimed.count === 0) return; // edited/archived meanwhile: a newer job owns the article
      await replaceArticleChunks(
        tx,
        organizationId,
        articleId,
        chunks.map((c, i) => ({ content: c, tokenCount: estimateTokenCount(c), embedding: vectors[i]! })),
      );
    });
  } catch (err) {
    const final = isPermanent(err) || ctx.attempt >= ctx.maxAttempts;
    logger.warn({ articleId, attempt: ctx.attempt, final, err: err instanceof Error ? err.message : err }, 'kb indexing failed');
    await prisma.kbArticle.updateMany({
      where: { id: articleId, organizationId, version: article.version },
      data: { indexStatus: final ? 'FAILED' : 'PENDING', indexError: safeErrorMessage(err).slice(0, 500) },
    });
    if (!final) throw err; // let the queue retry with backoff
  }
}

let queue: TaskQueue<IndexJob> | undefined;
export function kbIndexQueue(): TaskQueue<IndexJob> {
  queue ??= createTaskQueue<IndexJob>('kb-indexing', processIndexJob, {
    attempts: config.kb.indexMaxAttempts,
    backoffMs: config.isTest ? 20 : 5_000,
    concurrency: 2,
  });
  return queue;
}

/** Marks the article PENDING and schedules (re)indexing. */
export async function enqueueIndexing(organizationId: string, articleId: string, force = false): Promise<void> {
  await prisma.kbArticle.updateMany({
    where: { id: articleId, organizationId, status: { not: 'ARCHIVED' } },
    data: { indexStatus: 'PENDING', indexError: null, indexAttempts: 0 },
  });
  await kbIndexQueue().enqueue({ organizationId, articleId, force });
}

export async function removeFromIndex(organizationId: string, articleId: string): Promise<void> {
  await withTransaction(async (tx) => {
    await deleteArticleChunks(tx, organizationId, articleId);
    await tx.kbArticle.updateMany({
      where: { id: articleId, organizationId },
      data: { indexStatus: 'NOT_INDEXED', indexError: null, indexedAt: null, indexedContentHash: null, chunkCount: 0 },
    });
  });
}

/**
 * Startup recovery for the in-process queue (BullMQ persists its own jobs):
 * re-queues work interrupted by a restart, and articles embedded with a different model.
 */
export async function resumePendingIndexing(): Promise<number> {
  const provider = (() => {
    try {
      return requireEmbeddingProvider();
    } catch {
      return null;
    }
  })();
  if (!provider) return 0;
  const articles = await prisma.kbArticle.findMany({
    where: {
      status: { not: 'ARCHIVED' },
      OR: [{ indexStatus: { in: ['PENDING', 'PROCESSING'] } }, { indexStatus: 'INDEXED', embeddingModel: { not: provider.model } }],
    },
    select: { id: true, organizationId: true },
    take: 5000,
  });
  for (const a of articles) await kbIndexQueue().enqueue({ organizationId: a.organizationId, articleId: a.id });
  if (articles.length) logger.info({ count: articles.length }, 'resumed knowledge-base indexing');
  return articles.length;
}
