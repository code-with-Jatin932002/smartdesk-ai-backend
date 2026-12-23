import { rateLimit, type Options } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { config } from '../config/index.js';
import { redis } from '../config/redis.js';
import { buildErrorBody } from '../utils/api-response.js';
import { requestIdOf } from '../utils/request.js';

function store(prefix: string): Options['store'] | undefined {
  if (!redis) return undefined; // in-memory (fine for a single instance / development)
  const client = redis;
  return new RedisStore({
    prefix: `rl:${prefix}:`,
    sendCommand: (command: string, ...args: string[]) => client.call(command, ...args) as Promise<RedisReply>,
  });
}

function limiter(prefix: string, limit: number, windowMs = config.rateLimit.windowMs) {
  const s = store(prefix);
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ...(s ? { store: s } : {}),
    handler: (req, res) => {
      res.status(429).json(buildErrorBody('RATE_LIMITED', 'Too many requests, please try again later', requestIdOf(req)));
    },
  });
}

/** Applies to the whole API. */
export const globalRateLimiter = limiter('global', config.rateLimit.max);

/** Strict limiter for credential / token endpoints (brute-force & enumeration protection). */
export const authRateLimiter = limiter('auth', config.rateLimit.authMax);

/**
 * Per-user limiter for endpoints that call paid AI providers (chat + semantic search).
 * Must run after `authenticate`; keyed by user id so it follows the user across IPs.
 */
export const aiRateLimiter = (() => {
  const s = store('ai');
  return rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: config.ai.userRequestsPer10Min,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => `u:${req.auth?.userId ?? 'anonymous'}`,
    validate: { keyGeneratorIpFallback: false },
    ...(s ? { store: s } : {}),
    handler: (req, res) => {
      res.status(429).json(buildErrorBody('RATE_LIMITED', 'You are sending AI requests too quickly. Please wait a few minutes.', requestIdOf(req)));
    },
  });
})();
