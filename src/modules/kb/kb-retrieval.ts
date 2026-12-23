import { config } from '../../config/index.js';
import { assertWithinBudget, embedTexts } from '../../services/ai/ai.service.js';
import type { TenantAuthContext } from '../../types/auth.js';
import { kbScope } from './kb-access.js';
import { searchSimilarChunks, type SimilarChunk } from './kb-vector-store.js';

export interface RetrievedChunk extends SimilarChunk {
  /** Stable reference for citations within one answer (S1, S2 ...). */
  ref: string;
}

export interface RetrieveOptions {
  limit?: number;
  minScore?: number;
  includeDrafts?: boolean;
  /** Max chunks taken from any single article (diversity). */
  perArticle?: number;
  /** Reuse an already computed query embedding (saves a provider call). */
  queryEmbedding?: QueryEmbedding;
}

export interface QueryEmbedding {
  vector: number[];
  model: string;
}

/** Embeds a search query for this organization (usage attributed to the caller). */
export async function embedQuery(auth: TenantAuthContext, query: string): Promise<QueryEmbedding> {
  await assertWithinBudget(auth.organizationId);
  const { vectors, model } = await embedTexts(
    { organizationId: auth.organizationId, membershipId: auth.membershipId, operation: 'embed_query' },
    [query],
    'RETRIEVAL_QUERY',
  );
  return { vector: vectors[0]!, model };
}

/**
 * Semantic retrieval for ONE organization, limited to what the caller may read.
 * The organization comes from the authenticated membership – never from the request.
 */
export async function retrieveRelevantChunks(auth: TenantAuthContext, query: string, opts: RetrieveOptions = {}): Promise<RetrievedChunk[]> {
  const limit = opts.limit ?? config.kb.topK;
  const minScore = opts.minScore ?? config.kb.minScore;
  const perArticle = opts.perArticle ?? 3;
  const scope = kbScope(auth);
  const statuses = opts.includeDrafts && scope.canManage ? ['DRAFT', 'PUBLISHED'] : ['PUBLISHED'];

  const { vector, model } = opts.queryEmbedding ?? (await embedQuery(auth, query));

  const candidates = await searchSimilarChunks({
    organizationId: auth.organizationId,
    embedding: vector,
    embeddingModel: model,
    audiences: scope.audiences,
    statuses,
    limit: limit * 3,
  });

  const perArticleCount = new Map<string, number>();
  const picked: RetrievedChunk[] = [];
  for (const c of candidates) {
    if (c.score < minScore) break; // sorted by similarity
    const n = perArticleCount.get(c.articleId) ?? 0;
    if (n >= perArticle) continue;
    perArticleCount.set(c.articleId, n + 1);
    picked.push({ ...c, ref: `S${picked.length + 1}` });
    if (picked.length >= limit) break;
  }
  return picked;
}
