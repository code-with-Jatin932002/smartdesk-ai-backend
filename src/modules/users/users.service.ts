import { prisma } from '../../config/prisma.js';
import type { AuthContext } from '../../types/auth.js';
import { toMembershipDto, toOrganizationDto, toUserDto } from '../auth/auth.mappers.js';
import type { UpdateProfileInput } from './users.schemas.js';

export async function getProfile(auth: AuthContext) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
  const membership = auth.membershipId
    ? await prisma.membership.findUnique({ where: { id: auth.membershipId }, include: { organization: true } })
    : null;
  return {
    user: { ...toUserDto(user), platformRole: user.platformRole },
    organization: membership ? toOrganizationDto(membership.organization) : null,
    membership: membership ? toMembershipDto(membership) : null,
    permissions: [...auth.permissions].sort(),
  };
}

export function getPermissions(auth: AuthContext) {
  return {
    platformRole: auth.platformRole,
    role: auth.role,
    isOwner: auth.isOwner,
    organizationId: auth.organizationId,
    permissions: [...auth.permissions].sort(),
  };
}

/** Organizations the caller can switch into (ACTIVE memberships of active organizations). */
export async function listMyOrganizations(auth: AuthContext) {
  const memberships = await prisma.membership.findMany({
    where: { userId: auth.userId, status: 'ACTIVE', organization: { isActive: true } },
    include: { organization: true },
    orderBy: { createdAt: 'asc' },
  });
  return memberships.map((m) => ({
    organization: toOrganizationDto(m.organization),
    role: m.role,
    isOwner: m.isOwner,
    current: m.organizationId === auth.organizationId,
  }));
}

/** Only the caller's own record can be changed: the id comes from the session, never the request. */
export async function updateProfile(auth: AuthContext, input: UpdateProfileInput) {
  const user = await prisma.user.update({
    where: { id: auth.userId },
    data: {
      ...(input.firstName !== undefined ? { firstName: input.firstName } : {}),
      ...(input.lastName !== undefined ? { lastName: input.lastName } : {}),
    },
  });
  return toUserDto(user);
}
