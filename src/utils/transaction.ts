import { Prisma } from '../generated/prisma/client.js';
import { prisma } from '../config/prisma.js';
import { logger } from '../config/logger.js';

export type TxClient = Prisma.TransactionClient;

/** Callbacks to run after the transaction owning a client commits (keyed by the tx client). */
const afterCommitHooks = new WeakMap<object, (() => void)[]>();

/**
 * Runs `fn` once the surrounding withTransaction() commits; skipped on rollback.
 * Outside withTransaction (plain client) it runs on the next tick.
 */
export function onCommit(tx: TxClient | typeof prisma, fn: () => void): void {
  const hooks = afterCommitHooks.get(tx);
  if (hooks) hooks.push(fn);
  else setImmediate(fn);
}

export interface TransactionOptions {
  isolationLevel?: Prisma.TransactionIsolationLevel;
  /** Retries on serialization / write-conflict failures (P2034). */
  maxRetries?: number;
  timeoutMs?: number;
  maxWaitMs?: number;
}

/**
 * Runs `fn` in an interactive transaction. Everything inside commits or rolls back together.
 * Retries automatically when Postgres aborts the transaction because of a concurrent write.
 */
export async function withTransaction<T>(fn: (tx: TxClient) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
  const { isolationLevel, maxRetries = 3, timeoutMs = 10_000, maxWaitMs = 5_000 } = options;
  for (let attempt = 1; ; attempt++) {
    const hooks: (() => void)[] = [];
    try {
      const result = await prisma.$transaction(
        async (tx) => {
          afterCommitHooks.set(tx, hooks);
          return fn(tx);
        },
        {
          timeout: timeoutMs,
          maxWait: maxWaitMs,
          ...(isolationLevel ? { isolationLevel } : {}),
        },
      );
      for (const hook of hooks) {
        try {
          hook();
        } catch (err) {
          logger.error({ err }, 'after-commit hook failed');
        }
      }
      return result;
    } catch (err) {
      const retryable = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034';
      if (!retryable || attempt >= maxRetries) throw err;
      logger.warn({ attempt }, 'transaction conflict, retrying');
      await new Promise((r) => setTimeout(r, 20 * attempt));
    }
  }
}
