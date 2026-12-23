import { AiError } from './types.js';

/** Runs `fn` with an AbortSignal that fires after `timeoutMs`; rejects with AI_TIMEOUT even if `fn` ignores the signal. */
export async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, timeoutMs: number, label: string): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AiError('AI_TIMEOUT', `${label}: timed out after ${timeoutMs}ms`, true));
    }, timeoutMs);
  });
  try {
    return await Promise.race([fn(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface RetryOptions {
  retries: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onRetry?: (err: AiError, attempt: number) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retries retryable AiErrors with exponential backoff + full jitter (honouring Retry-After, capped). */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const base = opts.baseDelayMs ?? 250;
  const max = opts.maxDelayMs ?? 4000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      const aiErr = err instanceof AiError ? err : new AiError('AI_UNAVAILABLE', (err as Error)?.message ?? 'unknown error', false);
      if (!aiErr.retryable || attempt >= opts.retries) throw aiErr;
      opts.onRetry?.(aiErr, attempt + 1);
      const backoff = Math.random() * Math.min(max, base * 2 ** attempt);
      await sleep(Math.min(max, Math.max(backoff, aiErr.retryAfterMs ?? 0)));
    }
  }
}
