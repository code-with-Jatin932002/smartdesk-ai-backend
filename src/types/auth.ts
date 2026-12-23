import type { MembershipRole, PlatformRole } from '../generated/prisma/enums.js';
import type { Permission } from '../modules/rbac/permissions.js';

/**
 * The only source of identity + tenant context. Built by the authenticate middleware from the
 * DB-verified session + active membership. Never populated from client input.
 */
export interface AuthContext {
  userId: string;
  sessionId: string;
  emailVerified: boolean;
  platformRole: PlatformRole | null;
  /** null only for platform sessions of a SUPER_ADMIN without an organization */
  organizationId: string | null;
  membershipId: string | null;
  role: MembershipRole | null;
  isOwner: boolean;
  permissions: ReadonlySet<Permission>;
}

/** AuthContext guaranteed to be bound to an organization (see getTenantAuth / requireOrganization). */
export interface TenantAuthContext extends AuthContext {
  organizationId: string;
  membershipId: string;
  role: MembershipRole;
}

export interface AccessTokenClaims {
  sub: string; // user id
  sid: string; // session id
  org: string | null; // organization id (null = platform-only session)
  exp?: number; // expiry (unix seconds), set by jsonwebtoken
}

export interface RequestMeta {
  ipAddress?: string;
  userAgent?: string;
}
