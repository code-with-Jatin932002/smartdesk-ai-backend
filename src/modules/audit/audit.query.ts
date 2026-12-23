import { prisma } from '../../config/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { tenantDb } from '../../services/tenant-db.js';
import type { TenantAuthContext } from '../../types/auth.js';
import { and, buildDateRangeFilter } from '../../utils/filtering.js';
import { paginate } from '../../utils/pagination.js';
import type { ListAuditLogsQuery, ListPlatformAuditLogsQuery } from './audit.schemas.js';

const actorSelect = { select: { id: true, email: true, firstName: true, lastName: true } } as const;

function toDto(row: Prisma.AuditLogGetPayload<{ include: { actor: typeof actorSelect } }>) {
  return {
    id: row.id,
    action: row.action,
    organizationId: row.organizationId,
    actor: row.actor,
    targetType: row.targetType,
    targetId: row.targetId,
    metadata: row.metadata,
    ipAddress: row.ipAddress,
    createdAt: row.createdAt,
  };
}

/** Organization audit trail – tenant-scoped. */
export async function listOrganizationAuditLogs(auth: TenantAuthContext, q: ListAuditLogsQuery) {
  const db = tenantDb(auth.organizationId);
  const range = buildDateRangeFilter(q.from, q.to);
  const where = and(
    q.action ? { action: q.action } : undefined,
    q.actorUserId ? { actorUserId: q.actorUserId } : undefined,
    q.targetId ? { targetId: q.targetId } : undefined,
    range ? { createdAt: range } : undefined,
  ) as Prisma.AuditLogWhereInput;
  const { items, meta } = await paginate(
    q,
    (page) => db.auditLog.findMany({ where, include: { actor: actorSelect }, orderBy: { createdAt: 'desc' }, ...page }),
    () => db.auditLog.count({ where }),
  );
  return { items: items.map(toDto), meta };
}

/** Platform-wide audit trail – SUPER_ADMIN only. */
export async function listPlatformAuditLogs(q: ListPlatformAuditLogsQuery) {
  const range = buildDateRangeFilter(q.from, q.to);
  const where = and(
    q.action ? { action: q.action } : undefined,
    q.actorUserId ? { actorUserId: q.actorUserId } : undefined,
    q.organizationId ? { organizationId: q.organizationId } : undefined,
    range ? { createdAt: range } : undefined,
  ) as Prisma.AuditLogWhereInput;
  const { items, meta } = await paginate(
    q,
    (page) => prisma.auditLog.findMany({ where, include: { actor: actorSelect }, orderBy: { createdAt: 'desc' }, ...page }),
    () => prisma.auditLog.count({ where }),
  );
  return { items: items.map(toDto), meta };
}
