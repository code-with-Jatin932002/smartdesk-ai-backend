import { Redis } from 'ioredis';
import { config } from './index.js';
import { logger } from './logger.js';

/** Redis is optional. When REDIS_URL is unset, `redis` is null and in-memory fallbacks are used. */
export const redis: Redis | null = config.redisUrl
  ? new Redis(config.redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2, enableOfflineQueue: false })
  : null;

redis?.on('error', (err: Error) => logger.warn({ err: err.message }, 'redis error'));
