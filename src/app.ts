import { initNotificationDispatch } from './modules/notifications/notification-dispatcher.js';
import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import { config } from './config/index.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { globalRateLimiter } from './middleware/rate-limit.js';
import { requestLogger } from './middleware/request-logger.js';
import { corsMiddleware, helmetMiddleware } from './middleware/security.js';
import { healthRouter } from './modules/health/health.routes.js';
import { v1Router } from './routes/index.js';

export function createApp(): Express {
  // Ticket activity -> notifications (outbox dispatcher; idempotent).
  initNotificationDispatch();
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('query parser', 'simple');

  app.use(requestLogger);
  app.use(helmetMiddleware);
  app.use(corsMiddleware);
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  app.use('/api/health', healthRouter);
  app.use('/api', globalRateLimiter);
  app.use(config.apiPrefix, v1Router);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
