import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { tenantDb } from '../../services/tenant-db.js';
import { storage } from '../../services/storage/storage.service.js';
import { KB_DOCUMENT_POLICY, validateUpload } from '../../services/storage/file-validation.js';
import type { RequestMeta, TenantAuthContext } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import { and, buildOrderBy } from '../../utils/filtering.js';
import { paginate } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { recordAudit } from '../audit/audit.service.js';
import { kbScope, kbScopeWhere } from './kb-access.js';
import { enqueueIndexing, removeFromIndex } from './kb-indexing.js';
import { retrieveRelevantChunks } from './kb-retrieval.js';
import { articleInclude, toArticleDto, toCategoryDto } from './kb.mappers.js';
import type {
  CreateArticleInput,
  CreateCategoryInput,
  ListArticlesQuery,
  SemanticSearchQuery,
  UpdateArticleInput,
  UpdateCategoryInput,
  UploadDocumentFields,
} from './kb.schemas.js';

const audit = (auth: TenantAuthContext, meta: RequestMeta | undefined, action: Parameters<typeof recordAudit>[1]['action'], targetType: string, targetId: string, metadata?: Prisma.InputJsonObject) => ({
  action,
  organizationId: auth.organizationId,
  actorUserId: auth.userId,
  targetType,
  targetId,
  ...(metadata ? { metadata } : {}),
  ...(meta ? { meta } : {}),
});

// ───────────────────────── Categories ─────────────────────────

export async function listCategories(auth: TenantAuthContext) {
  const scope = kbScope(auth);
  const rows = await tenantDb(auth.organizationId).kbCategory.findMany({
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    include: { _count: { select: { articles: { where: kbScopeWhere(scope) } } } },
  });
  return rows.map(toCategoryDto);
}

async function assertCategory(organizationId: string, categoryId: string | null | undefined) {
  if (!categoryId) return;
  const found = await tenantDb(organizationId).kbCategory.findFirst({ where: { id: categoryId }, select: { id: true } });
  if (!found) throw AppError.badRequest('Category not found');
}

export async function createCategory(auth: TenantAuthContext, input: CreateCategoryInput, meta: RequestMeta) {
  return withTransaction(async (tx) => {
    const c = await tx.kbCategory.create({ data: { organizationId: auth.organizationId, ...input } });
    await recordAudit(tx, audit(auth, meta, 'kb.category_created', 'kb_category', c.id, { name: c.name }));
    return toCategoryDto(c);
  });
}

export async function updateCategory(auth: TenantAuthContext, categoryId: string, input: UpdateCategoryInput, meta: RequestMeta) {
  return withTransaction(async (tx) => {
    const res = await tx.kbCategory.updateMany({ where: { id: categoryId, organizationId: auth.organizationId }, data: input });
    if (res.count === 0) throw AppError.notFound('Category not found');
    await recordAudit(tx, audit(auth, meta, 'kb.category_updated', 'kb_category', categoryId, { fields: Object.keys(input) }));
    return toCategoryDto(await tx.kbCategory.findUniqueOrThrow({ where: { id: categoryId } }));
  });
}

/** Articles in a deleted category become uncategorised (never deleted). */
export async function deleteCategory(auth: TenantAuthContext, categoryId: string, meta: RequestMeta) {
  await withTransaction(async (tx) => {
    const c = await tx.kbCategory.findFirst({ where: { id: categoryId, organizationId: auth.organizationId } });
    if (!c) throw AppError.notFound('Category not found');
    await tx.kbArticle.updateMany({ where: { organizationId: auth.organizationId, categoryId }, data: { categoryId: null } });
    await tx.kbCategory.delete({ where: { id: categoryId } });
    await recordAudit(tx, audit(auth, meta, 'kb.category_deleted', 'kb_category', categoryId, { name: c.name }));
  });
}

// ───────────────────────── Articles ─────────────────────────

async function loadVisibleArticle(auth: TenantAuthContext, articleId: string) {
  const scope = kbScope(auth);
  const article = await tenantDb(auth.organizationId).kbArticle.findFirst({ where: { id: articleId, ...kbScopeWhere(scope) }, include: articleInclude });
  if (!article) throw AppError.notFound('Article not found');
  return { article, scope };
}

async function loadManagedArticle(auth: TenantAuthContext, articleId: string) {
  const article = await tenantDb(auth.organizationId).kbArticle.findFirst({ where: { id: articleId } });
  if (!article) throw AppError.notFound('Article not found');
  return article;
}

async function reloadDto(auth: TenantAuthContext, articleId: string, withContent = true) {
  const { article, scope } = await loadVisibleArticle(auth, articleId);
  return toArticleDto(article, { withContent, manager: scope.canManage });
}

export async function listArticles(auth: TenantAuthContext, q: ListArticlesQuery) {
  const scope = kbScope(auth);
  const db = tenantDb(auth.organizationId);
  const where = and(
    kbScopeWhere(scope),
    q.status ? { status: { in: q.status } } : undefined,
    q.audience ? { audience: q.audience } : undefined,
    q.categoryId ? { categoryId: q.categoryId === 'none' ? null : q.categoryId } : undefined,
    q.sourceType ? { sourceType: q.sourceType } : undefined,
    q.indexStatus && scope.canManage ? { indexStatus: { in: q.indexStatus } } : undefined,
    q.search
      ? {
          OR: [
            { title: { contains: q.search, mode: 'insensitive' } },
            { summary: { contains: q.search, mode: 'insensitive' } },
            { content: { contains: q.search, mode: 'insensitive' } },
          ],
        }
      : undefined,
  ) as Prisma.KbArticleWhereInput;
  const { items, meta } = await paginate(
    q,
    (p) => db.kbArticle.findMany({ where, include: articleInclude, orderBy: [buildOrderBy(q.sortBy, q.sortOrder), { id: 'asc' }], ...p }),
    () => db.kbArticle.count({ where }),
  );
  return { items: items.map((a) => toArticleDto(a, { withContent: false, manager: scope.canManage })), meta };
}

export function getArticle(auth: TenantAuthContext, articleId: string) {
  return reloadDto(auth, articleId);
}

export async function createArticle(auth: TenantAuthContext, input: CreateArticleInput, meta: RequestMeta) {
  await assertCategory(auth.organizationId, input.categoryId);
  const id = await withTransaction(async (tx) => {
    const a = await tx.kbArticle.create({
      data: {
        organizationId: auth.organizationId,
        title: input.title,
        content: input.content,
        summary: input.summary ?? null,
        categoryId: input.categoryId ?? null,
        audience: input.audience,
        sourceType: 'ARTICLE',
        authorMembershipId: auth.membershipId,
        status: input.publish ? 'PUBLISHED' : 'DRAFT',
        publishedAt: input.publish ? new Date() : null,
        indexStatus: 'PENDING',
      },
    });
    await recordAudit(tx, audit(auth, meta, 'kb.article_created', 'kb_article', a.id, { title: a.title, published: input.publish }));
    return a.id;
  });
  await enqueueIndexing(auth.organizationId, id);
  return reloadDto(auth, id);
}

export async function updateArticle(auth: TenantAuthContext, articleId: string, input: UpdateArticleInput, meta: RequestMeta) {
  const current = await loadManagedArticle(auth, articleId);
  if (current.status === 'ARCHIVED') throw AppError.badRequest('Restore the article before editing it');
  await assertCategory(auth.organizationId, input.categoryId);
  const { version, ...changes } = input;
  const contentChanged = ['title', 'content', 'summary'].some((k) => k in changes);

  await withTransaction(async (tx) => {
    const res = await tx.kbArticle.updateMany({
      where: { id: articleId, organizationId: auth.organizationId, version },
      data: { ...changes, version: { increment: 1 }, updatedByMembershipId: auth.membershipId },
    });
    if (res.count === 0) throw AppError.conflict('The article was changed by someone else. Reload and try again.');
    await recordAudit(tx, audit(auth, meta, 'kb.article_updated', 'kb_article', articleId, { fields: Object.keys(changes), version: version + 1 }));
  });
  if (contentChanged) await enqueueIndexing(auth.organizationId, articleId);
  return reloadDto(auth, articleId);
}

export async function publishArticle(auth: TenantAuthContext, articleId: string, meta: RequestMeta) {
  const a = await loadManagedArticle(auth, articleId);
  if (a.status !== 'DRAFT') throw AppError.badRequest(`Only draft articles can be published (current: ${a.status})`);
  await withTransaction(async (tx) => {
    await tx.kbArticle.update({ where: { id: articleId }, data: { status: 'PUBLISHED', publishedAt: new Date(), updatedByMembershipId: auth.membershipId } });
    await recordAudit(tx, audit(auth, meta, 'kb.article_published', 'kb_article', articleId));
  });
  if (a.indexStatus === 'NOT_INDEXED' || a.indexStatus === 'FAILED') await enqueueIndexing(auth.organizationId, articleId);
  return reloadDto(auth, articleId);
}

/** Archived articles are removed from the vector index immediately (no longer retrievable). */
export async function archiveArticle(auth: TenantAuthContext, articleId: string, meta: RequestMeta) {
  const a = await loadManagedArticle(auth, articleId);
  if (a.status === 'ARCHIVED') throw AppError.badRequest('Article is already archived');
  await withTransaction(async (tx) => {
    await tx.kbArticle.update({
      where: { id: articleId },
      data: { status: 'ARCHIVED', archivedAt: new Date(), version: { increment: 1 }, updatedByMembershipId: auth.membershipId },
    });
    await recordAudit(tx, audit(auth, meta, 'kb.article_archived', 'kb_article', articleId));
  });
  await removeFromIndex(auth.organizationId, articleId);
  return reloadDto(auth, articleId);
}

export async function restoreArticle(auth: TenantAuthContext, articleId: string, meta: RequestMeta) {
  const a = await loadManagedArticle(auth, articleId);
  if (a.status !== 'ARCHIVED') throw AppError.badRequest('Only archived articles can be restored');
  await withTransaction(async (tx) => {
    await tx.kbArticle.update({
      where: { id: articleId },
      data: { status: 'DRAFT', archivedAt: null, publishedAt: null, version: { increment: 1 }, updatedByMembershipId: auth.membershipId },
    });
    await recordAudit(tx, audit(auth, meta, 'kb.article_restored', 'kb_article', articleId));
  });
  await enqueueIndexing(auth.organizationId, articleId, true);
  return reloadDto(auth, articleId);
}

export async function deleteArticle(auth: TenantAuthContext, articleId: string, meta: RequestMeta) {
  const a = await loadManagedArticle(auth, articleId);
  await withTransaction(async (tx) => {
    // chunks cascade with the article
    await tx.kbArticle.delete({ where: { id: articleId } });
    await recordAudit(tx, audit(auth, meta, 'kb.article_deleted', 'kb_article', articleId, { title: a.title }));
  });
  if (a.fileStorageKey) await storage.remove(a.fileStorageKey).catch((err: unknown) => logger.error({ err, articleId }, 'failed to remove kb file'));
}

// ───────────────────────── Documents ─────────────────────────

export async function uploadDocument(auth: TenantAuthContext, file: Express.Multer.File | undefined, fields: UploadDocumentFields, meta: RequestMeta) {
  if (!file) throw AppError.badRequest('Attach a document in the "file" field');
  const v = await validateUpload(file.originalname, file.buffer, KB_DOCUMENT_POLICY);
  await assertCategory(auth.organizationId, fields.categoryId);

  // Duplicate handling: identical bytes already in this organization's knowledge base.
  const duplicate = await tenantDb(auth.organizationId).kbArticle.findFirst({ where: { fileSha256: v.sha256 }, select: { id: true, title: true } });
  if (duplicate) {
    throw new AppError(409, 'CONFLICT', `This document was already uploaded as "${duplicate.title}"`, [{ path: 'file', message: `duplicateOf:${duplicate.id}` }]);
  }

  const key = await storage.put(auth.organizationId, file.buffer);
  let id: string;
  try {
    id = await withTransaction(async (tx) => {
      const a = await tx.kbArticle.create({
        data: {
          organizationId: auth.organizationId,
          title: fields.title ?? v.fileName.replace(/\.[^.]+$/, '').slice(0, 200).padEnd(3, '_'),
          summary: fields.summary ?? null,
          categoryId: fields.categoryId ?? null,
          audience: fields.audience,
          sourceType: 'DOCUMENT',
          content: '', // filled by text extraction
          authorMembershipId: auth.membershipId,
          status: fields.publish ? 'PUBLISHED' : 'DRAFT',
          publishedAt: fields.publish ? new Date() : null,
          fileName: v.fileName,
          fileMimeType: v.mimeType,
          fileSizeBytes: v.sizeBytes,
          fileStorageKey: key,
          fileSha256: v.sha256,
          indexStatus: 'PENDING',
        },
      });
      await recordAudit(tx, audit(auth, meta, 'kb.document_uploaded', 'kb_article', a.id, { fileName: v.fileName, sizeBytes: v.sizeBytes, sha256: v.sha256 }));
      return a.id;
    });
  } catch (err) {
    await storage.remove(key).catch(() => undefined);
    throw err; // a concurrent identical upload hits the unique (org, sha256) index -> 409
  }
  await enqueueIndexing(auth.organizationId, id);
  return reloadDto(auth, id, false);
}

export async function openDocument(auth: TenantAuthContext, articleId: string) {
  const { article } = await loadVisibleArticle(auth, articleId);
  if (!article.fileStorageKey || !article.fileMimeType || !article.fileName) throw AppError.notFound('This article has no source document');
  return { stream: storage.read(article.fileStorageKey), fileName: article.fileName, mimeType: article.fileMimeType, sizeBytes: article.fileSizeBytes ?? 0 };
}

// ───────────────────────── Indexing ─────────────────────────

export async function reindexArticle(auth: TenantAuthContext, articleId: string, force: boolean, meta: RequestMeta) {
  const a = await loadManagedArticle(auth, articleId);
  if (a.status === 'ARCHIVED') throw AppError.badRequest('Archived articles are not indexed');
  if (a.indexStatus === 'PROCESSING') throw AppError.conflict('The article is being indexed right now');
  await recordAudit(prisma, audit(auth, meta, 'kb.reindex_requested', 'kb_article', articleId, { force }));
  await enqueueIndexing(auth.organizationId, articleId, force);
  return reloadDto(auth, articleId, false);
}

/** failed: retry FAILED; stale: FAILED + never indexed + other embedding model; all: everything (forced). */
export async function reindexAll(auth: TenantAuthContext, scope: 'failed' | 'stale' | 'all', currentModel: string | null, meta: RequestMeta) {
  const base = { organizationId: auth.organizationId, status: { not: 'ARCHIVED' as const }, indexStatus: { not: 'PROCESSING' as const } };
  const where: Prisma.KbArticleWhereInput =
    scope === 'failed'
      ? { ...base, indexStatus: 'FAILED' }
      : scope === 'stale'
        ? { ...base, OR: [{ indexStatus: { in: ['FAILED', 'NOT_INDEXED'] } }, ...(currentModel ? [{ embeddingModel: { not: currentModel } }] : [])] }
        : base;
  const articles = await prisma.kbArticle.findMany({ where, select: { id: true }, take: 10_000 });
  await recordAudit(prisma, audit(auth, meta, 'kb.reindex_requested', 'organization', auth.organizationId, { scope, count: articles.length }));
  for (const a of articles) await enqueueIndexing(auth.organizationId, a.id, scope === 'all');
  return { queued: articles.length };
}

export async function indexStats(auth: TenantAuthContext) {
  const groups = await prisma.kbArticle.groupBy({ by: ['indexStatus'], where: { organizationId: auth.organizationId, status: { not: 'ARCHIVED' } }, _count: { _all: true } });
  const chunks = await prisma.kbChunk.count({ where: { organizationId: auth.organizationId } });
  return { byStatus: Object.fromEntries(groups.map((g) => [g.indexStatus, g._count._all])), chunks };
}

// ───────────────────────── Semantic search ─────────────────────────

export async function semanticSearch(auth: TenantAuthContext, q: SemanticSearchQuery) {
  const chunks = await retrieveRelevantChunks(auth, q.q, { limit: q.limit, includeDrafts: q.includeDrafts });
  return chunks.map((c) => ({
    articleId: c.articleId,
    title: c.title,
    chunkId: c.chunkId,
    chunkIndex: c.chunkIndex,
    score: Math.round(c.score * 1000) / 1000,
    excerpt: c.content.length > 600 ? `${c.content.slice(0, 600)}…` : c.content,
  }));
}
