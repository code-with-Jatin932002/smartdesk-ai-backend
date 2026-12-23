import type { Prisma } from '../../generated/prisma/client.js';

const personSelect = { id: true, user: { select: { firstName: true, lastName: true } } } as const;

export const articleInclude = {
  category: { select: { id: true, name: true } },
  author: { select: personSelect },
  updatedBy: { select: personSelect },
} satisfies Prisma.KbArticleInclude;

type ArticleRow = Prisma.KbArticleGetPayload<{ include: typeof articleInclude }>;
type Person = { id: string; user: { firstName: string; lastName: string } } | null;

/** Authors are shown by name only (no emails) because employees can read articles. */
const person = (p: Person) => (p ? { membershipId: p.id, firstName: p.user.firstName, lastName: p.user.lastName } : null);

export function toArticleDto(a: ArticleRow, opts: { withContent: boolean; manager: boolean }) {
  return {
    id: a.id,
    title: a.title,
    summary: a.summary,
    ...(opts.withContent ? { content: a.content } : {}),
    status: a.status,
    audience: a.audience,
    sourceType: a.sourceType,
    version: a.version,
    category: a.category,
    author: person(a.author),
    updatedBy: person(a.updatedBy),
    document: a.sourceType === 'DOCUMENT' ? { fileName: a.fileName, mimeType: a.fileMimeType, sizeBytes: a.fileSizeBytes } : null,
    publishedAt: a.publishedAt,
    archivedAt: a.archivedAt,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    // Processing details are operational data for knowledge managers only.
    ...(opts.manager
      ? {
          index: {
            status: a.indexStatus,
            error: a.indexError,
            attempts: a.indexAttempts,
            indexedAt: a.indexedAt,
            chunkCount: a.chunkCount,
            embeddingModel: a.embeddingModel,
          },
        }
      : {}),
  };
}

export function toCategoryDto(c: { id: string; name: string; description: string | null; sortOrder: number; createdAt: Date; updatedAt: Date; _count?: { articles: number } }) {
  return {
    id: c.id,
    name: c.name,
    description: c.description,
    sortOrder: c.sortOrder,
    ...(c._count ? { articleCount: c._count.articles } : {}),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}
