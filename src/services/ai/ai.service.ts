import { config } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/app-error.js';
import { getChatProviders, getEmbeddingProvider } from './ai.registry.js';
import { withRetry, withTimeout } from './resilience.js';
import { AiError, emptyUsage, type ChatRequest, type ChatResult, type EmbeddingProvider, type EmbeddingTask, type TokenUsage } from './types.js';

export type AiOperation = 'chat' | 'embed_document' | 'embed_query' | 'embed_ticket' | 'ticket_triage' | 'ticket_summary' | 'ticket_resolution';

/** Who the call is for: usage is always attributed to (and budgeted per) an organization. */
export interface AiCallContext {
  organizationId: string;
  membershipId: string | null;
  operation: AiOperation;
}

async function recordUsage(ctx: AiCallContext, provider: string, model: string, usage: TokenUsage, latencyMs: number, error?: AiError) {
  try {
    await prisma.aiUsage.create({
      data: {
        organizationId: ctx.organizationId,
        membershipId: ctx.membershipId,
        operation: ctx.operation,
        provider,
        model,
        ...usage,
        latencyMs: Math.round(latencyMs),
        success: !error,
        errorCode: error?.code ?? null,
      },
    });
  } catch (err) {
    logger.error({ err }, 'failed to record AI usage');
  }
}

/** Throws 429 once the organization has spent its daily token budget. */
export async function assertWithinBudget(organizationId: string): Promise<void> {
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  const agg = await prisma.aiUsage.aggregate({ where: { organizationId, createdAt: { gte: since } }, _sum: { totalTokens: true } });
  if ((agg._sum.totalTokens ?? 0) >= config.ai.orgDailyTokenLimit) {
    throw new AppError(429, 'RATE_LIMITED', 'Your organization has reached its daily AI usage limit. Please try again tomorrow.');
  }
}

/** One provider attempt-chain with timeout + retries; usage recorded per attempt. */
async function call<T extends { usage: TokenUsage }>(
  ctx: AiCallContext,
  provider: { name: string; model: string },
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return withRetry(
    async () => {
      const started = performance.now();
      try {
        const result = await withTimeout(fn, config.ai.requestTimeoutMs, provider.name);
        await recordUsage(ctx, provider.name, provider.model, result.usage, performance.now() - started);
        return result;
      } catch (err) {
        const aiErr = err instanceof AiError ? err : new AiError('AI_UNAVAILABLE', 'provider threw', true);
        await recordUsage(ctx, provider.name, provider.model, emptyUsage(), performance.now() - started, aiErr);
        throw aiErr;
      }
    },
    {
      retries: config.ai.maxRetries,
      onRetry: (err, attempt) => logger.warn({ provider: provider.name, code: err.code, attempt, op: ctx.operation }, 'retrying AI call'),
    },
  );
}

export function requireEmbeddingProvider(): EmbeddingProvider {
  const p = getEmbeddingProvider();
  if (!p) throw new AiError('AI_NOT_CONFIGURED', 'No embedding provider configured (GEMINI_API_KEY)', false);
  return p;
}

export async function embedTexts(ctx: AiCallContext, texts: string[], task: EmbeddingTask): Promise<{ vectors: number[][]; model: string }> {
  const provider = requireEmbeddingProvider();
  if (texts.length === 0) return { vectors: [], model: provider.model };
  const result = await call(ctx, provider, (signal) => provider.embed(texts, task, signal));
  if (result.vectors.length !== texts.length || result.vectors.some((v) => v.length !== config.ai.embeddingDimensions)) {
    throw new AiError('AI_BAD_RESPONSE', 'embedding provider returned unexpected dimensions', false);
  }
  return { vectors: result.vectors, model: provider.model };
}

/** Chat completion with provider fallback (Groq first, then Gemini if configured). */
export async function chatComplete(ctx: AiCallContext, req: ChatRequest): Promise<ChatResult & { provider: string; model: string }> {
  const providers = getChatProviders();
  if (providers.length === 0) throw new AiError('AI_NOT_CONFIGURED', 'No chat provider configured (GROQ_API_KEY)', false);
  let lastError: AiError | undefined;
  for (const provider of providers) {
    try {
      const result = await call(ctx, provider, (signal) => provider.complete(req, signal));
      return { ...result, provider: provider.name, model: provider.model };
    } catch (err) {
      lastError = err as AiError;
      logger.warn({ provider: provider.name, code: lastError.code }, 'chat provider failed; trying fallback');
    }
  }
  throw lastError ?? new AiError('AI_UNAVAILABLE', 'all chat providers failed', true);
}
