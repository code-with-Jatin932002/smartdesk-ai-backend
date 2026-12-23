import type { Prisma, Team } from '../../generated/prisma/client.js';
import { tenantDb } from '../../services/tenant-db.js';
import type { RequestMeta, TenantAuthContext } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import { and, buildSearchFilter } from '../../utils/filtering.js';
import { paginate } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { recordAudit, type AuditAction } from '../audit/audit.service.js';
import { TEAM_ELIGIBLE_ROLES } from '../rbac/permissions.js';
import type { CreateTeamInput, ListTeamsQuery, UpdateTeamInput } from './teams.schemas.js';

const teamDetailInclude = {
  members: {
    include: {
      membership: {
        select: { id: true, role: true, status: true, user: { select: { id: true, email: true, firstName: true, lastName: true } } },
      },
    },
    orderBy: { createdAt: 'asc' },
  },
} as const satisfies Prisma.TeamInclude;

function toTeamDto(team: Team & { _count?: { members: number } }) {
  return {
    id: team.id,
    name: team.name,
    description: team.description,
    memberCount: team._count?.members,
    createdAt: team.createdAt,
    updatedAt: team.updatedAt,
  };
}

function audit(auth: TenantAuthContext, action: AuditAction, teamId: string, meta: RequestMeta, metadata: Prisma.InputJsonObject = {}) {
  return { action, organizationId: auth.organizationId, actorUserId: auth.userId, targetType: 'team', targetId: teamId, metadata, meta };
}

export async function listTeams(auth: TenantAuthContext, q: ListTeamsQuery) {
  const db = tenantDb(auth.organizationId);
  const where = and(
    buildSearchFilter(q.search, ['name']),
    q.mine ? { members: { some: { membershipId: auth.membershipId } } } : undefined,
  ) as Prisma.TeamWhereInput;
  const { items, meta } = await paginate(
    q,
    (page) => db.team.findMany({ where, include: { _count: { select: { members: true } } }, orderBy: { name: 'asc' }, ...page }),
    () => db.team.count({ where }),
  );
  return { items: items.map(toTeamDto), meta };
}

export async function getTeam(auth: TenantAuthContext, teamId: string) {
  const team = await tenantDb(auth.organizationId).team.findFirst({ where: { id: teamId }, include: teamDetailInclude });
  if (!team) throw AppError.notFound('Team not found');
  return {
    ...toTeamDto({ ...team, _count: { members: team.members.length } }),
    members: team.members.map((m) => ({ ...m.membership, addedAt: m.createdAt })),
  };
}

export async function createTeam(auth: TenantAuthContext, input: CreateTeamInput, meta: RequestMeta) {
  const team = await withTransaction(async (tx) => {
    const created = await tx.team.create({
      data: { organizationId: auth.organizationId, name: input.name, description: input.description ?? null },
    });
    await recordAudit(tx, audit(auth, 'team.created', created.id, meta, { name: created.name }));
    return created;
  });
  return toTeamDto(team);
}

export async function updateTeam(auth: TenantAuthContext, teamId: string, input: UpdateTeamInput, meta: RequestMeta) {
  const existing = await tenantDb(auth.organizationId).team.findFirst({ where: { id: teamId } });
  if (!existing) throw AppError.notFound('Team not found');
  const team = await withTransaction(async (tx) => {
    const updated = await tx.team.update({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
      },
    });
    await recordAudit(tx, audit(auth, 'team.updated', teamId, meta, { changes: input as Prisma.InputJsonObject }));
    return updated;
  });
  return toTeamDto(team);
}

export async function deleteTeam(auth: TenantAuthContext, teamId: string, meta: RequestMeta) {
  const existing = await tenantDb(auth.organizationId).team.findFirst({ where: { id: teamId } });
  if (!existing) throw AppError.notFound('Team not found');
  await withTransaction(async (tx) => {
    const routed = await tx.ticket.findMany({ where: { teamId: existing.id, organizationId: auth.organizationId }, select: { id: true, organizationId: true } });
    if (routed.length) {
      await tx.ticket.updateMany({ where: { teamId: existing.id, organizationId: auth.organizationId }, data: { teamId: null } });
      await tx.ticketActivity.createMany({
        data: routed.map((t) => ({
          organizationId: t.organizationId,
          ticketId: t.id,
          actorMembershipId: auth.membershipId,
          type: 'TEAM_CHANGED' as const,
          fromValue: existing.id,
          toValue: null,
          metadata: { reason: 'team_deleted', teamName: existing.name },
        })),
      });
    }
    await tx.team.deleteMany({ where: { id: existing.id, organizationId: auth.organizationId } });
    await recordAudit(tx, audit(auth, 'team.deleted', teamId, meta, { name: existing.name }));
  });
}

export async function addTeamMember(auth: TenantAuthContext, teamId: string, membershipId: string, meta: RequestMeta) {
  const db = tenantDb(auth.organizationId);
  const [team, membership] = await Promise.all([
    db.team.findFirst({ where: { id: teamId } }),
    db.membership.findFirst({ where: { id: membershipId } }),
  ]);
  if (!team) throw AppError.notFound('Team not found');
  if (!membership) throw AppError.notFound('Member not found');
  if (membership.status !== 'ACTIVE') throw AppError.badRequest('Member is deactivated');
  if (!TEAM_ELIGIBLE_ROLES.includes(membership.role)) throw AppError.badRequest('Only IT admins and support agents can join teams');

  await withTransaction(async (tx) => {
    await tx.teamMember.create({ data: { organizationId: auth.organizationId, teamId, membershipId } });
    await recordAudit(tx, audit(auth, 'team.member_added', teamId, meta, { membershipId, userId: membership.userId }));
  });
  return getTeam(auth, teamId);
}

export async function removeTeamMember(auth: TenantAuthContext, teamId: string, membershipId: string, meta: RequestMeta) {
  await withTransaction(async (tx) => {
    const removed = await tx.teamMember.deleteMany({ where: { teamId, membershipId, organizationId: auth.organizationId } });
    if (removed.count === 0) throw AppError.notFound('Team member not found');
    await recordAudit(tx, audit(auth, 'team.member_removed', teamId, meta, { membershipId }));
  });
}
