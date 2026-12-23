import type { Request, Response } from 'express';
import { getEmbeddingProvider } from '../../services/ai/ai.registry.js';
import { sendCreated, sendMessage, sendSuccess } from '../../utils/api-response.js';
import { getRequestMeta, getTenantAuth } from '../../utils/request.js';
import * as service from './kb.service.js';
import {
  uploadDocumentFieldsSchema,
  type CreateArticleInput,
  type CreateCategoryInput,
  type ListArticlesQuery,
  type SemanticSearchQuery,
  type UpdateArticleInput,
  type UpdateCategoryInput,
} from './kb.schemas.js';

const articleId = (req: Request) => (req.params as { articleId: string }).articleId;
const categoryId = (req: Request) => (req.params as { categoryId: string }).categoryId;

export async function listCategories(req: Request, res: Response) {
  sendSuccess(res, await service.listCategories(getTenantAuth(req)));
}
export async function createCategory(req: Request, res: Response) {
  sendCreated(res, await service.createCategory(getTenantAuth(req), req.body as CreateCategoryInput, getRequestMeta(req)));
}
export async function updateCategory(req: Request, res: Response) {
  sendSuccess(res, await service.updateCategory(getTenantAuth(req), categoryId(req), req.body as UpdateCategoryInput, getRequestMeta(req)));
}
export async function deleteCategory(req: Request, res: Response) {
  await service.deleteCategory(getTenantAuth(req), categoryId(req), getRequestMeta(req));
  sendMessage(res, 'Category deleted');
}

export async function listArticles(req: Request, res: Response) {
  const { items, meta } = await service.listArticles(getTenantAuth(req), req.query as unknown as ListArticlesQuery);
  sendSuccess(res, items, 200, { pagination: meta });
}
export async function getArticle(req: Request, res: Response) {
  sendSuccess(res, await service.getArticle(getTenantAuth(req), articleId(req)));
}
export async function createArticle(req: Request, res: Response) {
  sendCreated(res, await service.createArticle(getTenantAuth(req), req.body as CreateArticleInput, getRequestMeta(req)));
}
export async function updateArticle(req: Request, res: Response) {
  sendSuccess(res, await service.updateArticle(getTenantAuth(req), articleId(req), req.body as UpdateArticleInput, getRequestMeta(req)));
}
export async function publishArticle(req: Request, res: Response) {
  sendSuccess(res, await service.publishArticle(getTenantAuth(req), articleId(req), getRequestMeta(req)));
}
export async function archiveArticle(req: Request, res: Response) {
  sendSuccess(res, await service.archiveArticle(getTenantAuth(req), articleId(req), getRequestMeta(req)));
}
export async function restoreArticle(req: Request, res: Response) {
  sendSuccess(res, await service.restoreArticle(getTenantAuth(req), articleId(req), getRequestMeta(req)));
}
export async function deleteArticle(req: Request, res: Response) {
  await service.deleteArticle(getTenantAuth(req), articleId(req), getRequestMeta(req));
  sendMessage(res, 'Article deleted');
}

/** 202: stored and queued; text extraction + embedding happen in the background. */
export async function uploadDocument(req: Request, res: Response) {
  const fields = uploadDocumentFieldsSchema.parse(req.body ?? {});
  sendSuccess(res, await service.uploadDocument(getTenantAuth(req), req.file, fields, getRequestMeta(req)), 202);
}

export async function downloadDocument(req: Request, res: Response) {
  const file = await service.openDocument(getTenantAuth(req), articleId(req));
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Content-Length', String(file.sizeBytes));
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  file.stream.on('error', () => res.destroy());
  file.stream.pipe(res);
}

export async function reindexArticle(req: Request, res: Response) {
  const { force } = req.body as { force: boolean };
  sendSuccess(res, await service.reindexArticle(getTenantAuth(req), articleId(req), force, getRequestMeta(req)), 202);
}
export async function reindexAll(req: Request, res: Response) {
  const { scope } = req.body as { scope: 'failed' | 'stale' | 'all' };
  sendSuccess(res, await service.reindexAll(getTenantAuth(req), scope, getEmbeddingProvider()?.model ?? null, getRequestMeta(req)), 202);
}
export async function indexStats(req: Request, res: Response) {
  sendSuccess(res, await service.indexStats(getTenantAuth(req)));
}

export async function search(req: Request, res: Response) {
  sendSuccess(res, await service.semanticSearch(getTenantAuth(req), req.query as unknown as SemanticSearchQuery));
}
