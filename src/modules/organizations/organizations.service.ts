import { prisma } from '../../config/prisma.js';
import type { Membership, Prisma } from '../../generated/prisma/client.js';
import { tenantDb } from '../../services/tenant-db.js';
import type { RequestMeta, TenantAuthContext } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import { and, buildOrderBy, buildSearchFilter } from '../../utils/filtering.js';
import { paginate } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { recordAudit } from '../audit/audit.service.js';
import { toMembershipDto, toOrganizationDto } from '../auth/auth.mappers.js';
import { revokeUserSessions } from '../auth/session.service.js';
import { TEAM_ELIGIBLE_ROLES } from '../rbac/permissions.js';
import { unassignActiveTickets } from '../tickets/ticket-maintenance.js';
import { applySettingsUpdate, normalizeSettings, type UpdateOrganizationSettingsInput } from './organization-settings.js';
import { disconnectMembership } from '../../realtime/socket.js';
import type {
  ListMembersQuery,
  UpdateMemberRoleInput,
  UpdateMemberStatusInput,
  UpdateOrganizationInput,
} from './organizations.schemas.js';

const memberInclude = {
  user: { select: { id: true, email: true, firstName: true, lastName: true, emailVerifiedAt: true, lastLoginAt: true } },
  teamMembers: { select: { team: { select: { id: true, name: true } } } },
} as const;

type MemberRow = Prisma.MembershipGetPayload<{ include: typeof memberInclude }>;

function toMemberDto(m: MemberRow) {
  const { user, teamMembers, ...membership } = m;
  return {
    ...toMembershipDto(membership),
    user: {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      emailVerified: user.emailVerifiedAt !== null,
      lastLoginAt: user.lastLoginAt,
    },
    teams: teamMembers.map((t) => t.team),
  };
}

// ───────────────────────────── organization ─────────────────────────────

export async function getCurrentOrganization(auth: TenantAuthContext) {
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: auth.organizationId } });
  return toOrganizationDto(org);
}

export async function updateCurrentOrganization(auth: TenantAuthContext, input: UpdateOrganizationInput, meta: RequestMeta) {
  const org = await withTransaction(async (tx) => {
    const before = await tx.organization.findUniqueOrThrow({ where: { id: auth.organizationId } });
    const updated = await tx.organization.update({ where: { id: auth.organizationId }, data: { name: input.name } });
    await recordAudit(tx, {
      action: 'organization.updated',
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      targetType: 'organization',
      targetId: auth.organizationId,
      metadata: { from: { name: before.name }, to: { name: updated.name } },
      meta,
    });
    return updated;
  });
  return toOrganizationDto(org);
}

export async function getSettings(auth: TenantAuthContext) {
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: auth.organizationId }, select: { settings: true } });
  return normalizeSettings(org.settings);
}

export async function updateSettings(auth: TenantAuthContext, input: UpdateOrganizationSettingsInput, meta: RequestMeta) {
  return withTransaction(async (tx) => {
    const org = await tx.organization.findUniqueOrThrow({ where: { id: auth.organizationId }, select: { settings: true } });
    const next = applySettingsUpdate(normalizeSettings(org.settings), input);
    await tx.organization.update({ where: { id: auth.organizationId }, data: { settings: next } });
    await recordAudit(tx, {
      action: 'organization.settings_updated',
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      targetType: 'organization',
      targetId: auth.organizationId,
      metadata: { changes: input as Prisma.InputJsonObject },
      meta,
    });
    return next;
  });
}

// ───────────────────────────── members ─────────────────────────────

export async function listMembers(auth: TenantAuthContext, query: ListMembersQuery) {
  const db = tenantDb(auth.organizationId);
  const where = and(
    query.role ? { role: query.role } : undefined,
    query.status ? { status: query.status } : undefined,
    query.teamId ? { teamMembers: { some: { teamId: query.teamId } } } : undefined,
    buildSearchFilter(query.search, ['user.email', 'user.firstName', 'user.lastName']),
  ) as Prisma.MembershipWhereInput;
  const { items, meta } = await paginate(
    query,
    (page) =>
      db.membership.findMany({
        where,
        include: memberInclude,
        orderBy: buildOrderBy(query.sortBy, query.sortOrder) as Prisma.MembershipOrderByWithRelationInput,
        ...page,
      }),
    () => db.membership.count({ where }),
  );
  return { items: items.map(toMemberDto), meta };
}

/** Membership ids from other organizations are filtered out by tenantDb -> 404, never 403. */
export async function getMember(auth: TenantAuthContext, membershipId: string) {
  const member = await tenantDb(auth.organizationId).membership.findFirst({ where: { id: membershipId }, include: memberInclude });
  if (!member) throw AppError.notFound('Member not found');
  return toMemberDto(member);
}

/** Shared object-level rules for changing another member. */
async function loadManageableMember(auth: TenantAuthContext, membershipId: string): Promise<Membership> {
  const target = await tenantDb(auth.organizationId).membership.findFirst({ where: { id: membershipId } });
  if (!target) throw AppError.notFound('Member not found');
  if (target.id === auth.membershipId) throw AppError.badRequest('You cannot change your own role or status');
  if (target.isOwner) throw AppError.forbidden('The organization owner cannot be changed');
  return target;
}

export async function updateMemberStatus(auth: TenantAuthContext, membershipId: string, input: UpdateMemberStatusInput, meta: RequestMeta) {
  const target = await loadManageableMember(auth, membershipId);
  if (target.status === input.status) return getMember(auth, membershipId);

  await withTransaction(async (tx) => {
    await tx.membership.updateMany({
      where: { id: target.id, organizationId: auth.organizationId },
      data: { status: input.status, deactivatedAt: input.status === 'DEACTIVATED' ? new Date() : null },
    });
    if (input.status === 'DEACTIVATED') {
      await revokeUserSessions(target.userId, 'membership_deactivated', { organizationId: auth.organizationId }, tx);
      await unassignActiveTickets(tx, auth.organizationId, target.id, auth.membershipId, 'assignee_deactivated');
    }
    await recordAudit(tx, {
      action: input.status === 'DEACTIVATED' ? 'member.deactivated' : 'member.activated',
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      targetType: 'membership',
      targetId: target.id,
      metadata: { userId: target.userId },
      meta,
    });
  });
  // Live sockets carry the old authorization snapshot: drop them.
  if (input.status === 'DEACTIVATED') disconnectMembership(target.id);
  return getMember(auth, membershipId);
}

export async function updateMemberRole(auth: TenantAuthContext, membershipId: string, input: UpdateMemberRoleInput, meta: RequestMeta) {
  const target = await loadManageableMember(auth, membershipId);
  if (target.role === input.role) return getMember(auth, membershipId);

  await withTransaction(async (tx) => {
    await tx.membership.updateMany({ where: { id: target.id, organizationId: auth.organizationId }, data: { role: input.role } });
    // Only agents/admins can be on support teams.
    let removedFromTeams = 0;
    if (!TEAM_ELIGIBLE_ROLES.includes(input.role)) {
      removedFromTeams = (await tx.teamMember.deleteMany({ where: { membershipId: target.id, organizationId: auth.organizationId } })).count;
      await unassignActiveTickets(tx, auth.organizationId, target.id, auth.membershipId, 'assignee_role_changed');
    }
    await recordAudit(tx, {
      action: 'member.role_changed',
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      targetType: 'membership',
      targetId: target.id,
      metadata: { userId: target.userId, from: target.role, to: input.role, removedFromTeams },
      meta,
    });
  });
  disconnectMembership(target.id); // role/permissions changed
  return getMember(auth, membershipId);
}
