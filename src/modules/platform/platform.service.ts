import { prisma } from '../../config/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { RequestMeta } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import { and, buildSearchFilter } from '../../utils/filtering.js';
import { paginate } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { addDays } from '../../utils/duration.js';
import { recordAudit } from '../audit/audit.service.js';
import { toOrganizationDto, toUserDto } from '../auth/auth.mappers.js';
import type { ListOrganizationsQuery, ListUsersQuery } from './platform.schemas.js';

export async function getPlatformStats() {
  const now = new Date();
  const since = addDays(now, -30);
  const [organizations, activeOrganizations, users, activeUsers, newUsers30d, newOrganizations30d, activeSessions, pendingInvitations, roles] =
    await Promise.all([
      prisma.organization.count(),
      prisma.organization.count({ where: { isActive: true } }),
      prisma.user.count(),
      prisma.user.count({ where: { isActive: true } }),
      prisma.user.count({ where: { createdAt: { gte: since } } }),
      prisma.organization.count({ where: { createdAt: { gte: since } } }),
      prisma.session.count({ where: { revokedAt: null, expiresAt: { gt: now } } }),
      prisma.invitation.count({ where: { acceptedAt: null, revokedAt: null, expiresAt: { gt: now } } }),
      prisma.membership.groupBy({ by: ['role'], where: { status: 'ACTIVE' }, _count: { _all: true } }),
    ]);
  return {
    organizations: { total: organizations, active: activeOrganizations, newLast30Days: newOrganizations30d },
    users: { total: users, active: activeUsers, newLast30Days: newUsers30d },
    activeMembershipsByRole: Object.fromEntries(roles.map((r) => [r.role, r._count._all])),
    activeSessions,
    pendingInvitations,
  };
}

// ───────────────────────────── organizations ─────────────────────────────

export async function listOrganizations(q: ListOrganizationsQuery) {
  const where = and(
    buildSearchFilter(q.search, ['name', 'slug']),
    q.isActive !== undefined ? { isActive: q.isActive } : undefined,
  ) as Prisma.OrganizationWhereInput;
  const { items, meta } = await paginate(
    q,
    (page) =>
      prisma.organization.findMany({
        where,
        include: { _count: { select: { memberships: true } } },
        orderBy: { createdAt: 'desc' },
        ...page,
      }),
    () => prisma.organization.count({ where }),
  );
  return {
    items: items.map((o) => ({ ...toOrganizationDto(o), isActive: o.isActive, memberCount: o._count.memberships })),
    meta,
  };
}

export async function getOrganization(organizationId: string) {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    include: { _count: { select: { teams: true, memberships: true } } },
  });
  if (!org) throw AppError.notFound('Organization not found');
  const [byRole, owner] = await Promise.all([
    prisma.membership.groupBy({ by: ['role', 'status'], where: { organizationId }, _count: { _all: true } }),
    prisma.membership.findFirst({
      where: { organizationId, isOwner: true },
      select: { user: { select: { id: true, email: true, firstName: true, lastName: true } } },
    }),
  ]);
  return {
    ...toOrganizationDto(org),
    isActive: org.isActive,
    owner: owner?.user ?? null,
    counts: { members: org._count.memberships, teams: org._count.teams },
    membershipsByRole: byRole.map((r) => ({ role: r.role, status: r.status, count: r._count._all })),
  };
}

export async function setOrganizationActive(actorUserId: string, organizationId: string, isActive: boolean, meta: RequestMeta) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId } });
  if (!org) throw AppError.notFound('Organization not found');
  if (org.isActive !== isActive) {
    await withTransaction(async (tx) => {
      await tx.organization.update({ where: { id: organizationId }, data: { isActive } });
      if (!isActive) {
        await tx.session.updateMany({
          where: { organizationId, revokedAt: null },
          data: { revokedAt: new Date(), revokedReason: 'organization_deactivated' },
        });
      }
      await recordAudit(tx, {
        action: isActive ? 'platform.organization_activated' : 'platform.organization_deactivated',
        organizationId,
        actorUserId,
        targetType: 'organization',
        targetId: organizationId,
        meta,
      });
    });
  }
  return getOrganization(organizationId);
}

// ───────────────────────────── users ─────────────────────────────

export async function listUsers(q: ListUsersQuery) {
  const where = and(
    buildSearchFilter(q.search, ['email', 'firstName', 'lastName']),
    q.isActive !== undefined ? { isActive: q.isActive } : undefined,
    q.platformRole ? { platformRole: q.platformRole } : undefined,
  ) as Prisma.UserWhereInput;
  const { items, meta } = await paginate(
    q,
    (page) => prisma.user.findMany({ where, include: { _count: { select: { memberships: true } } }, orderBy: { createdAt: 'desc' }, ...page }),
    () => prisma.user.count({ where }),
  );
  return {
    items: items.map((u) => ({ ...toUserDto(u), platformRole: u.platformRole, organizationCount: u._count.memberships })),
    meta,
  };
}

export async function getUser(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { memberships: { include: { organization: { select: { id: true, name: true, slug: true, isActive: true } } } } },
  });
  if (!user) throw AppError.notFound('User not found');
  return {
    ...toUserDto(user),
    platformRole: user.platformRole,
    memberships: user.memberships.map((m) => ({
      id: m.id,
      role: m.role,
      status: m.status,
      isOwner: m.isOwner,
      organization: m.organization,
    })),
  };
}

export async function setUserActive(actorUserId: string, userId: string, isActive: boolean, meta: RequestMeta) {
  if (userId === actorUserId) throw AppError.badRequest('You cannot change your own status');
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw AppError.notFound('User not found');
  if (user.platformRole) throw AppError.forbidden('Platform administrators cannot be changed through the API');
  if (user.isActive !== isActive) {
    await withTransaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { isActive } });
      if (!isActive) {
        await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: 'user_deactivated' } });
      }
      await recordAudit(tx, {
        action: isActive ? 'platform.user_activated' : 'platform.user_deactivated',
        organizationId: null,
        actorUserId,
        targetType: 'user',
        targetId: userId,
        meta,
      });
    });
  }
  return getUser(userId);
}
