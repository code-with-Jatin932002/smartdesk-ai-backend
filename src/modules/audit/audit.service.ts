import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { RequestMeta } from '../../types/auth.js';
import type { TxClient } from '../../utils/transaction.js';

/** Catalogue of audited actions (keep names stable: they are queried and filtered on). */
export const AUDIT_ACTIONS = [
  'organization.created',
  'organization.updated',
  'organization.settings_updated',
  'member.invited',
  'member.invitation_resent',
  'member.invitation_revoked',
  'member.invitation_accepted',
  'member.role_changed',
  'member.activated',
  'member.deactivated',
  'team.created',
  'team.updated',
  'team.deleted',
  'team.member_added',
  'team.member_removed',
  'auth.password_reset',
  'auth.refresh_token_reuse',
  'platform.organization_activated',
  'platform.organization_deactivated',
  'platform.user_activated',
  'platform.user_deactivated',
  'platform.settings_updated',
  'platform.super_admin_granted',
  'platform.super_admin_revoked',
  'ticket.assigned',
  'ticket.resolved',
  'ticket.reopened',
  'ticket.closed',
  'ticket.due_date_changed',
  'ticket.attachment_deleted',
  'kb.category_created',
  'kb.category_updated',
  'kb.category_deleted',
  'kb.article_created',
  'kb.article_updated',
  'kb.article_published',
  'kb.article_archived',
  'kb.article_restored',
  'kb.article_deleted',
  'kb.document_uploaded',
  'kb.reindex_requested',
  'chat.ticket_created',
  'ticket.ai_suggestion_accepted',
  'ticket.ai_suggestion_overridden',
  'ticket.ai_suggestion_dismissed',
  'ticket.ai_reply_approved',
  'notification.preferences_updated',
  'sla.breached',
  'sla.escalated',
  'analytics.report_exported',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditEntry {
  action: AuditAction;
  organizationId: string | null;
  actorUserId: string | null;
  targetType?: string;
  targetId?: string;
  metadata?: Prisma.InputJsonObject;
  meta?: RequestMeta;
}

function toData(entry: AuditEntry): Prisma.AuditLogUncheckedCreateInput {
  return {
    action: entry.action,
    organizationId: entry.organizationId,
    actorUserId: entry.actorUserId,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    metadata: entry.metadata ?? {},
    ipAddress: entry.meta?.ipAddress ?? null,
    userAgent: entry.meta?.userAgent ?? null,
  };
}

/**
 * Writes an audit entry inside the caller's transaction, so the log row exists
 * if and only if the audited change was committed.
 */
export async function recordAudit(tx: TxClient, entry: AuditEntry): Promise<void> {
  await tx.auditLog.create({ data: toData(entry) });
}

/** For events outside a transaction (e.g. security events). Never throws. */
export function recordAuditAsync(entry: AuditEntry): void {
  prisma.auditLog.create({ data: toData(entry) }).catch((err: unknown) => logger.error({ err, action: entry.action }, 'failed to write audit log'));
}
