import { afterAll, beforeEach } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { clearOutbox } from './api.js';
import { resetDb } from './db.js';
import { kbIndexQueue } from '../../src/modules/kb/kb-indexing.js';
import { ticketAiQueue } from '../../src/modules/ticket-ai/ticket-ai.service.js';
import { ticketEmbeddingQueue } from '../../src/modules/ticket-ai/ticket-similar.js';
import { notificationDispatchQueue } from '../../src/modules/notifications/notification-dispatcher.js';
import { notificationEmailQueue } from '../../src/modules/notifications/notifications.service.js';

beforeEach(async () => {
  // Let background work from the previous test finish before truncating.
  await Promise.all([kbIndexQueue().onIdle(), ticketAiQueue().onIdle(), ticketEmbeddingQueue().onIdle()]);
  await notificationDispatchQueue().onIdle();
  await notificationEmailQueue().onIdle();
  await resetDb();
  clearOutbox();
});

afterAll(async () => {
  await prisma.$disconnect();
});

afterAll(async () => {
  // Remove files written by attachment tests (only ever the dedicated test folder).
  const { config } = await import('../../src/config/index.js');
  const { rm } = await import('node:fs/promises');
  if (config.isTest && config.storage.root.endsWith('test-attachments')) await rm(config.storage.root, { recursive: true, force: true });
});
