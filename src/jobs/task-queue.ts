import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';

/**
 * Durable background processing.
 *  - REDIS_URL set   -> BullMQ (persistent, survives restarts, scales across instances).
 *  - REDIS_URL unset -> in-process queue with the same retry semantics (dev / single instance / tests).
 * Handlers receive the 1-based attempt number and the max attempts, so they can decide
 * whether a failure is final.
 */
export interface TaskContext {
  attempt: number;
  maxAttempts: number;
}
export type TaskHandler<T> = (data: T, ctx: TaskContext) => Promise<void>;

export interface TaskQueue<T> {
  enqueue(data: T, opts?: { delayMs?: number }): Promise<void>;
  /** Resolves when nothing is queued or running (in-process queue only; used by tests). */
  onIdle(): Promise<void>;
  close(): Promise<void>;
}

interface QueueOptions {
  attempts: number;
  backoffMs: number;
  concurrency: number;
}

function createMemoryQueue<T>(name: string, handler: TaskHandler<T>, opts: QueueOptions): TaskQueue<T> {
  const pending: { data: T; attempt: number }[] = [];
  const timers = new Set<NodeJS.Timeout>();
  let running = 0;
  let closed = false;
  let idleWaiters: (() => void)[] = [];

  const checkIdle = () => {
    if (running === 0 && pending.length === 0 && timers.size === 0) idleWaiters.splice(0).forEach((r) => r());
  };

  const pump = () => {
    while (!closed && running < opts.concurrency && pending.length > 0) {
      const item = pending.shift()!;
      running++;
      void handler(item.data, { attempt: item.attempt, maxAttempts: opts.attempts })
        .catch((err: unknown) => {
          if (item.attempt < opts.attempts) {
            const delay = opts.backoffMs * 2 ** (item.attempt - 1);
            const t = setTimeout(() => {
              timers.delete(t);
              pending.push({ data: item.data, attempt: item.attempt + 1 });
              pump();
            }, delay);
            t.unref();
            timers.add(t);
          } else {
            logger.error({ err, queue: name }, 'task failed permanently');
          }
        })
        .finally(() => {
          running--;
          pump();
          checkIdle();
        });
    }
  };

  return {
    enqueue(data, o) {
      if (closed) return Promise.resolve();
      if (o?.delayMs) {
        const t = setTimeout(() => {
          timers.delete(t);
          pending.push({ data, attempt: 1 });
          pump();
        }, o.delayMs);
        t.unref();
        timers.add(t);
      } else {
        pending.push({ data, attempt: 1 });
        queueMicrotask(pump);
      }
      return Promise.resolve();
    },
    onIdle() {
      return new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
        queueMicrotask(checkIdle);
      });
    },
    close() {
      closed = true;
      timers.forEach(clearTimeout);
      timers.clear();
      pending.length = 0;
      idleWaiters.splice(0).forEach((r) => r());
      idleWaiters = [];
      return Promise.resolve();
    },
  };
}

function createBullQueue<T>(name: string, handler: TaskHandler<T>, opts: QueueOptions): TaskQueue<T> {
  // BullMQ workers need blocking connections without a per-request retry cap.
  const connection = new Redis(config.redisUrl!, { maxRetriesPerRequest: null });
  connection.on('error', (err: Error) => logger.warn({ err: err.message, queue: name }, 'queue redis error'));
  const queue = new Queue<T>(name, {
    connection,
    defaultJobOptions: {
      attempts: opts.attempts,
      backoff: { type: 'exponential', delay: opts.backoffMs },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    },
  });
  let worker: Worker<T> | undefined;
  if (config.jobs.enabled) {
    worker = new Worker<T>(
      name,
      async (job: Job<T>) => handler(job.data, { attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? opts.attempts }),
      { connection, concurrency: opts.concurrency },
    );
    worker.on('failed', (job, err) => logger.warn({ queue: name, jobId: job?.id, err: err.message }, 'task attempt failed'));
  }
  return {
    async enqueue(data, o) {
      await (queue as unknown as Queue).add(name, data, o?.delayMs ? { delay: o.delayMs } : {});
    },
    onIdle: () => Promise.resolve(),
    async close() {
      await worker?.close();
      await queue.close();
      connection.disconnect();
    },
  };
}

export function createTaskQueue<T>(name: string, handler: TaskHandler<T>, opts: QueueOptions): TaskQueue<T> {
  const useBull = Boolean(config.redisUrl) && !config.isTest;
  logger.debug({ queue: name, backend: useBull ? 'bullmq' : 'memory' }, 'task queue created');
  return useBull ? createBullQueue(name, handler, opts) : createMemoryQueue(name, handler, opts);
}

export const usesDurableQueue = () => Boolean(config.redisUrl) && !config.isTest;
