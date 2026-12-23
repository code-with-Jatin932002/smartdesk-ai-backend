import type { z } from 'zod';
import { config } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/app-error.js';
import { chatComplete, type AiCallContext } from './ai.service.js';
import { AiError, type ChatMessage } from './types.js';

/** Extracts the outermost JSON object from a completion (tolerates code fences / prose). */
export function extractJson(raw: string): unknown {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

export interface StructuredResult<T> {
  data: T;
  provider: string;
  model: string;
}

/**
 * Structured generation: JSON-mode completion validated with Zod. One corrective retry
 * on invalid output; then a 503 (nothing is stored, nothing is applied).
 * Provider failures (after the AI layer's own retries/fallback) also map to 503.
 */
export async function generateStructured<S extends z.ZodType>(
  ctx: AiCallContext,
  messages: ChatMessage[],
  schema: S,
  opts: { maxTokens?: number; temperature?: number } = {},
): Promise<StructuredResult<z.infer<S>>> {
  const conversation = [...messages];
  for (let attempt = 0; attempt < 2; attempt++) {
    let content: string;
    let provider: string;
    let model: string;
    try {
      ({ content, provider, model } = await chatComplete(ctx, {
        messages: conversation,
        maxTokens: opts.maxTokens ?? config.ai.chatMaxTokens,
        temperature: opts.temperature ?? 0.1,
        json: true,
      }));
    } catch (err) {
      if (err instanceof AiError) {
        logger.warn({ code: err.code, op: ctx.operation }, 'structured generation failed');
        throw new AppError(503, 'SERVICE_UNAVAILABLE', 'AI suggestions are temporarily unavailable. Please try again later.');
      }
      throw err;
    }
    const parsed = schema.safeParse(extractJson(content));
    if (parsed.success) return { data: parsed.data, provider, model };
    logger.warn({ op: ctx.operation, attempt, issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`) }, 'AI output failed validation');
    conversation.push(
      { role: 'assistant', content: content.slice(0, 4000) },
      { role: 'user', content: 'Your previous reply did not match the required JSON format. Reply again with ONLY the JSON object, exactly as specified.' },
    );
  }
  throw new AppError(503, 'SERVICE_UNAVAILABLE', 'The AI returned an invalid response. Please try again later.');
}
