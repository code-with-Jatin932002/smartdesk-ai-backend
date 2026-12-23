import { config } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import type { Notification, Prisma } from '../../generated/prisma/client.js';
import type { NotificationType } from '../../generated/prisma/enums.js';
import { createTaskQueue, type TaskQueue } from '../../jobs/task-queue.js';
import { emitToMembership } from '../../realtime/socket.js';
import { sendMail } from '../../services/mail/mail.service.js';
import { tenantDb } from '../../services/tenant-db.js';
import type { RequestMeta, TenantAuthContext } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import { paginate, type PaginationQuery } from '../../utils/pagination.js';
import type { TxClient } from '../../utils/transaction.js';
import { recordAudit } from '../audit/audit.service.js';
import { normalizePreferences, type NotificationPreferences } from './notification-preferences.js';
import { notificationEmail } from './notification.templates.js';

export interface NotificationDraft {
  organizationId: string;
  recipientMembershipId: string;
  type: NotificationType;
  title: string;
  body: string;
  ticketId?: string | null;
  data?: Prisma.InputJsonObject;
  /** Same (recipient, dedupeKey) is stored at most once – retries/duplicate events are no-ops. */
  dedupeKey: string;
}

export const EMAIL_MAX_ATTEMPTS = 5;

export function toNotificationDto(n: Notification) {
  return { id: n.id, type: n.type, title: n.title, body: n.body, ticketId: n.ticketId, data: n.data, readAt: n.readAt, createdAt: n.createdAt };
}

/**
 * Inserts notifications (skipping duplicates and recipients who muted the type) and returns
 * only the rows actually created. Call `deliver()` with the result AFTER the transaction commits.
 */
export async function storeNotifications(tx: TxClient, drafts: NotificationDraft[]): Promise<Notification[]> {
  if (drafts.length === 0) return [];
  const recipients = await tx.membership.findMany({
    where: { id: { in: [...new Set(drafts.map((d) => d.recipientMembershipId))] }, status: 'ACTIVE', user: { isActive: true } },
    select: { id: true, notificationPreferences: true },
  });
  const prefs = new Map<string, NotificationPreferences>(recipients.map((r) => [r.id, normalizePreferences(r.notificationPreferences)]));
  const rows = drafts
    .filter((d) => prefs.has(d.recipientMembershipId) && !prefs.get(d.recipientMembershipId)!.mutedTypes.includes(d.type))
    .map((d) => ({
      organizationId: d.organizationId,
      recipientMembershipId: d.recipientMembershipId,
      type: d.type,
      title: d.title.slice(0, 200),
      body: d.body.slice(0, 1000),
      ticketId: d.ticketId ?? null,
      data: d.data ?? {},
      dedupeKey: d.dedupeKey.slice(0, 200),
      emailStatus: prefs.get(d.recipientMembershipId)!.emailEnabled ? ('PENDING' as const) : ('NOT_REQUIRED' as const),
    }));
  if (rows.length === 0) return [];
  return tx.notification.createManyAndReturn({ data: rows, skipDuplicates: true });
}

/** Real-time push + email queueing for newly created notifications. */
export async function deliver(created: Notification[]): Promise<void> {
  for (const n of created) {
    emitToMembership(n.recipientMembershipId, 'notification', toNotificationDto(n));
    if (n.emailStatus === 'PENDING') await notificationEmailQueue().enqueue({ notificationId: n.id });
  }
}

export async function notify(drafts: NotificationDraft[]): Promise<Notification[]> {
  const created = await storeNotifications(prisma, drafts);
  await deliver(created);
  return created;
}

// ───────────────────────── Email delivery (retried, idempotent) ─────────────────────────

interface EmailJob {
  notificationId: string;
}

export async function deliverNotificationEmail(job: EmailJob, attempt: number, maxAttempts: number): Promise<void> {
  const n = await prisma.notification.findUnique({
    where: { id: job.notificationId },
    include: { recipient: { select: { status: true, user: { select: { email: true, isActive: true } } } }, organization: { select: { name: true } } },
  });
  if (!n || n.emailStatus !== 'PENDING') return; // already sent / skipped / unknown -> nothing to do
  if (n.recipient.status !== 'ACTIVE' || !n.recipient.user.isActive) {
    await prisma.notification.update({ where: { id: n.id }, data: { emailStatus: 'SKIPPED' } });
    return;
  }
  // Claim this attempt (optimistic): concurrent workers cannot both send the same attempt.
  const claimed = await prisma.notification.updateMany({ where: { id: n.id, emailStatus: 'PENDING', emailAttempts: n.emailAttempts }, data: { emailAttempts: { increment: 1 } } });
  if (claimed.count === 0) return;
  try {
    await sendMail(n.recipient.user.email, notificationEmail(n, n.organization.name));
    await prisma.notification.update({ where: { id: n.id }, data: { emailStatus: 'SENT', emailSentAt: new Date(), emailError: null } });
  } catch (err) {
    const final = attempt >= maxAttempts || n.emailAttempts + 1 >= EMAIL_MAX_ATTEMPTS;
    const message = (err instanceof Error ? err.message : 'send failed').replace(/\S+@\S+/g, '<email>').slice(0, 300);
    await prisma.notification.update({ where: { id: n.id }, data: { emailStatus: final ? 'FAILED' : 'PENDING', emailError: message } });
    logger.warn({ notificationId: n.id, attempt, final }, 'notification email failed');
    if (!final) throw err; // queue retries with backoff
  }
}

let emailQueue: TaskQueue<EmailJob> | undefined;
export function notificationEmailQueue(): TaskQueue<EmailJob> {
  emailQueue ??= createTaskQueue<EmailJob>('notification-email', (job, ctx) => deliverNotificationEmail(job, ctx.attempt, ctx.maxAttempts), {
    attempts: EMAIL_MAX_ATTEMPTS,
    backoffMs: config.isTest ? 10 : 30_000,
    concurrency: 3,
  });
  return emailQueue;
}

/** Safety net: re-queues emails left PENDING (e.g. process crashed between commit and enqueue). */
export async function sweepPendingEmails(olderThanMs = 2 * 60_000): Promise<number> {
  const stuck = await prisma.notification.findMany({
    where: { emailStatus: 'PENDING', emailAttempts: { lt: EMAIL_MAX_ATTEMPTS }, createdAt: { lt: new Date(Date.now() - olderThanMs) } },
    select: { id: true },
    take: 500,
    orderBy: { createdAt: 'asc' },
  });
  for (const s of stuck) await notificationEmailQueue().enqueue({ notificationId: s.id });
  return stuck.length;
}

// ───────────────────────── In-app API (own notifications only) ─────────────────────────

export async function listNotifications(auth: TenantAuthContext, q: PaginationQuery & { unread?: boolean }) {
  const db = tenantDb(auth.organizationId);
  const where = { recipientMembershipId: auth.membershipId, ...(q.unread ? { readAt: null } : {}) };
  const [{ items, meta }, unread] = await Promise.all([
    paginate(
      q,
      (p) => db.notification.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...p }),
      () => db.notification.count({ where }),
    ),
    db.notification.count({ where: { recipientMembershipId: auth.membershipId, readAt: null } }),
  ]);
  return { items: items.map(toNotificationDto), meta: { pagination: meta, unread } };
}

export async function unreadCount(auth: TenantAuthContext) {
  return { unread: await tenantDb(auth.organizationId).notification.count({ where: { recipientMembershipId: auth.membershipId, readAt: null } }) };
}

export async function markRead(auth: TenantAuthContext, notificationId: string) {
  const res = await tenantDb(auth.organizationId).notification.updateMany({
    where: { id: notificationId, recipientMembershipId: auth.membershipId, readAt: null },
    data: { readAt: new Date() },
  });
  if (res.count === 0) {
    const exists = await tenantDb(auth.organizationId).notification.count({ where: { id: notificationId, recipientMembershipId: auth.membershipId } });
    if (!exists) throw AppError.notFound('Notification not found');
  }
}

export async function markAllRead(auth: TenantAuthContext) {
  const res = await tenantDb(auth.organizationId).notification.updateMany({ where: { recipientMembershipId: auth.membershipId, readAt: null }, data: { readAt: new Date() } });
  return { updated: res.count };
}

export async function getPreferences(auth: TenantAuthContext) {
  const m = await prisma.membership.findUniqueOrThrow({ where: { id: auth.membershipId }, select: { notificationPreferences: true } });
  return normalizePreferences(m.notificationPreferences);
}

export async function updatePreferences(auth: TenantAuthContext, input: Partial<NotificationPreferences>, meta: RequestMeta) {
  const next = { ...(await getPreferences(auth)), ...input };
  await prisma.membership.update({ where: { id: auth.membershipId }, data: { notificationPreferences: next } });
  await recordAudit(prisma, {
    action: 'notification.preferences_updated',
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    targetType: 'membership',
    targetId: auth.membershipId,
    metadata: next,
    meta,
  });
  return next;
}
