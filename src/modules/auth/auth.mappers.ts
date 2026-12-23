import type { Membership, Organization, User } from '../../generated/prisma/client.js';

export function toUserDto(user: User) {
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    isActive: user.isActive,
    emailVerified: user.emailVerifiedAt !== null,
    emailVerifiedAt: user.emailVerifiedAt,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  };
}

export function toOrganizationDto(org: Organization) {
  return { id: org.id, name: org.name, slug: org.slug, createdAt: org.createdAt };
}

export function toMembershipDto(m: Membership) {
  return { id: m.id, role: m.role, isOwner: m.isOwner, status: m.status, createdAt: m.createdAt, deactivatedAt: m.deactivatedAt };
}
