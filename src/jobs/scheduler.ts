import { logger } from '../config/logger.js';
import { autoCloseResolvedTickets } from './auto-close-tickets.job.js';
import { cleanupAuthData } from './cleanup-auth.job.js';
import { kbIndexQueue, resumePendingIndexing } from '../modules/kb/kb-indexing.js';
import { usesDurableQueue } from './task-queue.js';
import { dispatchPendingNotifications, notificationDispatchQueue } from '../modules/notifications/notification-dispatcher.js';
import { runReminders, runSlaMonitor } from '../modules/notifications/sla-monitor.js';
import { notificationEmailQueue, sweepPendingEmails } from '../modules/notifications/notifications.service.js';

interface Job {
  name: string;
  intervalMs: number;
  run: () => Promise<void>;
}

// In-process scheduler. When running multiple instances, move these to a Redis-backed queue (BullMQ).
const JOBS: Job[] = [
  { name: 'cleanup-auth', intervalMs: 60 * 60 * 1000, run: () => cleanupAuthData() },
  { name: 'auto-close-tickets', intervalMs: 15 * 60 * 1000, run: async () => void (await autoCloseResolvedTickets()) },
  { name: 'sla-monitor', intervalMs: 60 * 1000, run: async () => void (await runSlaMonitor()) },
  { name: 'reminders', intervalMs: 15 * 60 * 1000, run: async () => void (await runReminders()) },
  // Safety nets for the outbox / email queue (normally driven by after-commit kicks).
  { name: 'notification-sweep', intervalMs: 30 * 1000, run: async () => void (await dispatchPendingNotifications()) },
  { name: 'email-sweep', intervalMs: 5 * 60 * 1000, run: async () => void (await sweepPendingEmails()) },
];

const timers: NodeJS.Timeout[] = [];

export function startJobs(): void {
  // Knowledge-base indexing interrupted by a restart (in-process queue only; BullMQ persists jobs).
  if (usesDurableQueue()) {
    // start the BullMQ workers
    notificationDispatchQueue();
    notificationEmailQueue();
  }
  if (usesDurableQueue()) kbIndexQueue(); // start the BullMQ worker
  else void resumePendingIndexing().catch((err: unknown) => logger.error({ err }, 'failed to resume kb indexing'));
  for (const job of JOBS) {
    const tick = () => job.run().catch((err: unknown) => logger.error({ err, job: job.name }, 'job failed'));
    const timer = setInterval(tick, job.intervalMs);
    timer.unref();
    timers.push(timer);
  }
  logger.info({ jobs: JOBS.map((j) => j.name) }, 'background jobs started');
}

export function stopJobs(): void {
  timers.splice(0).forEach(clearInterval);
}
