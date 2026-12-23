import { Router } from 'express';
import { prisma } from '../../config/prisma.js';
import { redis } from '../../config/redis.js';
import { sendSuccess } from '../../utils/api-response.js';

export const healthRouter = Router();

/** Liveness: the process is up. Never touches dependencies. */
healthRouter.get('/', (_req, res) => {
  sendSuccess(res, { status: 'ok', uptimeSeconds: Math.round(process.uptime()), timestamp: new Date().toISOString() });
});

async function check(fn: () => Promise<unknown>, timeoutMs = 2000): Promise<'up' | 'down'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

/** Readiness: dependencies reachable. Returns 503 so load balancers stop routing traffic. */
healthRouter.get('/ready', async (_req, res) => {
  const checks: Record<string, 'up' | 'down' | 'disabled'> = {
    database: await check(() => prisma.$queryRaw`SELECT 1`),
    redis: redis ? await check(() => redis!.ping()) : 'disabled',
  };
  const ready = Object.values(checks).every((s) => s !== 'down');
  sendSuccess(res, { status: ready ? 'ready' : 'not_ready', checks }, ready ? 200 : 503);
});
