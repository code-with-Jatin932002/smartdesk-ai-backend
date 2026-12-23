import cors, { type CorsOptions } from 'cors';
import helmet from 'helmet';
import { config } from '../config/index.js';
import type { RequestHandler } from 'express';
import { AppError } from '../utils/app-error.js';

export const helmetMiddleware = helmet({
  // Pure JSON API: lock everything down.
  contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
  crossOriginResourcePolicy: { policy: 'same-site' },
  hsts: config.isProd ? { maxAge: 31_536_000, includeSubDomains: true } : false,
});

const allowedOrigins = new Set(config.corsOrigins);

const corsOptions: CorsOptions = {
  origin: (origin, cb) => cb(null, !origin || allowedOrigins.has(origin)),
  credentials: true,
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
  exposedHeaders: ['X-Request-Id', 'RateLimit', 'RateLimit-Policy', 'Retry-After'],
  maxAge: 600,
};

export const corsMiddleware = cors(corsOptions);

/**
 * CSRF defence for cookie-authenticated endpoints (refresh / logout):
 * browsers always send Origin on cross-site POSTs; reject any origin not on the allow-list.
 */
export const requireTrustedOrigin: RequestHandler = (req, _res, next) => {
  const origin = req.get('origin');
  if (origin && !allowedOrigins.has(origin)) return next(AppError.forbidden('Untrusted origin'));
  next();
};
