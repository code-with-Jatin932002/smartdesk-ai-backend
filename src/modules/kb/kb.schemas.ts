import { z } from 'zod';
import { paginationQuerySchema } from '../../utils/pagination.js';
import { sortQuerySchema } from '../../utils/filtering.js';

export const KB_STATUSES = ['DRAFT', 'PUBLISHED', 'ARCHIVED'] as const;
export const KB_AUDIENCES = ['ALL', 'STAFF'] as const;
export const KB_INDEX_STATUSES = ['NOT_INDEXED', 'PENDING', 'PROCESSING', 'INDEXED', 'FAILED'] as const;

const uuid = z.uuid();
const csv = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .string()
    .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
    .pipe(z.array(z.enum(values)).min(1).max(values.length));
const boolString = z.enum(['true', 'false']).transform((v) => v === 'true');

export const categoryIdParamSchema = z.object({ categoryId: uuid });
export const articleIdParamSchema = z.object({ articleId: uuid });

export const createCategorySchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    description: z.string().trim().max(500).optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();
export const updateCategorySchema = createCategorySchema.partial().refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

const title = z.string().trim().min(3).max(200);
const content = z.string().trim().min(1).max(200_000);
const summary = z.string().trim().max(500);

export const createArticleSchema = z
  .object({
    title,
    content,
    summary: summary.optional(),
    categoryId: uuid.nullable().optional(),
    audience: z.enum(KB_AUDIENCES).default('ALL'),
    publish: z.boolean().default(false),
  })
  .strict();

export const updateArticleSchema = z
  .object({
    /** Optimistic concurrency: the version the editor started from. */
    version: z.number().int().min(1),
    title: title.optional(),
    content: content.optional(),
    summary: summary.nullable().optional(),
    categoryId: uuid.nullable().optional(),
    audience: z.enum(KB_AUDIENCES).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 1, { message: 'Nothing to update' });

/** Multipart text fields that accompany an uploaded document. */
export const uploadDocumentFieldsSchema = z
  .object({
    title: title.optional(),
    summary: summary.optional(),
    categoryId: uuid.optional(),
    audience: z.enum(KB_AUDIENCES).default('ALL'),
    publish: boolString.default(false),
  })
  .strict();

export const listArticlesQuerySchema = paginationQuerySchema
  .extend(sortQuerySchema(['updatedAt', 'createdAt', 'publishedAt', 'title'], 'updatedAt').shape)
  .extend({
    search: z.string().trim().min(1).max(100).optional(),
    status: csv(KB_STATUSES).optional(),
    audience: z.enum(KB_AUDIENCES).optional(),
    categoryId: z.union([uuid, z.literal('none')]).optional(),
    sourceType: z.enum(['ARTICLE', 'DOCUMENT']).optional(),
    indexStatus: csv(KB_INDEX_STATUSES).optional(),
  })
  .strict();

export const semanticSearchQuerySchema = z
  .object({
    q: z.string().trim().min(3).max(500),
    limit: z.coerce.number().int().min(1).max(10).default(5),
    /** Admins only: also search drafts (to test documents before publishing). */
    includeDrafts: boolString.default(false),
  })
  .strict();

export const reindexArticleSchema = z.object({ force: z.boolean().default(true) }).strict();
export const reindexAllSchema = z.object({ scope: z.enum(['failed', 'stale', 'all']).default('failed') }).strict();

export type CreateCategoryInput = z.infer<typeof createCategorySchema>;
export type UpdateCategoryInput = z.infer<typeof updateCategorySchema>;
export type CreateArticleInput = z.infer<typeof createArticleSchema>;
export type UpdateArticleInput = z.infer<typeof updateArticleSchema>;
export type UploadDocumentFields = z.infer<typeof uploadDocumentFieldsSchema>;
export type ListArticlesQuery = z.infer<typeof listArticlesQuerySchema>;
export type SemanticSearchQuery = z.infer<typeof semanticSearchQuerySchema>;
