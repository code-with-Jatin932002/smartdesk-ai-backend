import { createApp } from './app.js';
import { config } from './config/index.js';
import { logger } from './config/logger.js';
import { prisma } from './config/prisma.js';
import { redis } from './config/redis.js';
import { startJobs, stopJobs } from './jobs/scheduler.js';
import { kbIndexQueue } from './modules/kb/kb-indexing.js';
import { notificationDispatchQueue } from './modules/notifications/notification-dispatcher.js';
import { notificationEmailQueue } from './modules/notifications/notifications.service.js';
import { closeRealtime, initRealtime } from './realtime/socket.js';

const app = createApp();

const server = app.listen(config.port, () => {
  initRealtime(server);
  logger.info(`SmartDesk AI API listening on http://localhost:${config.port} (${config.env})`);
  prisma
    .$queryRaw`SELECT 1`
    .then(() => logger.info('database connected'))
    .catch((err: unknown) => logger.error({ err }, 'database connection failed'));
  if (config.jobs.enabled) startJobs();
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  stopJobs();
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close(async () => {
    await closeRealtime().catch(() => undefined);
    await Promise.allSettled([kbIndexQueue().close(), notificationDispatchQueue().close(), notificationEmailQueue().close()]);
    await Promise.allSettled([prisma.$disconnect(), redis?.quit()]);
    process.exit(0);
  });
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => logger.error({ err: reason }, 'unhandled promise rejection'));
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception');
  void shutdown('uncaughtException');
});
