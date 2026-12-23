import { Router } from 'express';
import { authenticate, requireOrganization, requirePermission } from '../../middleware/authenticate.js';
import { aiRateLimiter } from '../../middleware/rate-limit.js';
import { uploadKbDocument } from '../../middleware/upload.js';
import { validate } from '../../middleware/validate.js';
import * as ctrl from './kb.controller.js';
import {
  articleIdParamSchema,
  categoryIdParamSchema,
  createArticleSchema,
  createCategorySchema,
  listArticlesQuerySchema,
  reindexAllSchema,
  reindexArticleSchema,
  semanticSearchQuerySchema,
  updateArticleSchema,
  updateCategorySchema,
} from './kb.schemas.js';

/**
 * Knowledge base. Reading: kb:read (+ per-article visibility in kb-access).
 * Authoring, publishing, uploads and indexing: kb:manage. Everything is scoped to the
 * caller's organization; other tenants' articles return 404.
 */
export const kbRouter = Router();
const read = requirePermission('kb:read');
const manage = requirePermission('kb:manage');
const byArticle = validate({ params: articleIdParamSchema });

kbRouter.use(authenticate, requireOrganization);

kbRouter.get('/search', read, aiRateLimiter, validate({ query: semanticSearchQuerySchema }), ctrl.search);

kbRouter.get('/categories', read, ctrl.listCategories);
kbRouter.post('/categories', manage, validate({ body: createCategorySchema }), ctrl.createCategory);
kbRouter.patch('/categories/:categoryId', manage, validate({ params: categoryIdParamSchema, body: updateCategorySchema }), ctrl.updateCategory);
kbRouter.delete('/categories/:categoryId', manage, validate({ params: categoryIdParamSchema }), ctrl.deleteCategory);

kbRouter.get('/articles', read, validate({ query: listArticlesQuerySchema }), ctrl.listArticles);
kbRouter.post('/articles', manage, validate({ body: createArticleSchema }), ctrl.createArticle);
kbRouter.get('/articles/:articleId', read, byArticle, ctrl.getArticle);
kbRouter.patch('/articles/:articleId', manage, validate({ params: articleIdParamSchema, body: updateArticleSchema }), ctrl.updateArticle);
kbRouter.delete('/articles/:articleId', manage, byArticle, ctrl.deleteArticle);
kbRouter.post('/articles/:articleId/publish', manage, byArticle, ctrl.publishArticle);
kbRouter.post('/articles/:articleId/archive', manage, byArticle, ctrl.archiveArticle);
kbRouter.post('/articles/:articleId/restore', manage, byArticle, ctrl.restoreArticle);
kbRouter.post('/articles/:articleId/reindex', manage, validate({ params: articleIdParamSchema, body: reindexArticleSchema }), ctrl.reindexArticle);
kbRouter.get('/articles/:articleId/document', read, byArticle, ctrl.downloadDocument);

// Permission is checked BEFORE the multipart body is read.
kbRouter.post('/documents', manage, uploadKbDocument, ctrl.uploadDocument);
kbRouter.post('/reindex', manage, validate({ body: reindexAllSchema }), ctrl.reindexAll);
kbRouter.get('/index-status', manage, ctrl.indexStats);
