import type { MembershipRole, PlatformRole } from '../../generated/prisma/enums.js';

/**
 * Single source of truth for authorization. Routes declare the permission they need
 * (requirePermission); roles are only ever mapped to permissions here.
 * The frontend may read these (GET /users/me/permissions) for UI hints, but the backend
 * always enforces them.
 */
export const PERMISSIONS = [
  // ── Platform (SUPER_ADMIN) ──
  'platform:organizations:read',
  'platform:organizations:manage',
  'platform:users:read',
  'platform:users:manage',
  'platform:stats:read',
  'platform:settings:manage',
  'platform:audit:read',

  // ── Organization administration ──
  'organization:read',
  'organization:update',
  'organization:settings:read',
  'organization:settings:manage', // SLA + AI configuration
  'members:read',
  'members:invite',
  'members:update_role',
  'members:update_status',
  'teams:read',
  'teams:manage',
  'audit:read',
  'analytics:read',

  // ── Tickets (enforced by the ticket module, scoped by ticket-access.policy) ──
  'tickets:create',
  'tickets:read:own',
  'tickets:read:assigned',
  'tickets:read:team',
  'tickets:read:all',
  'tickets:reply:own',
  'tickets:accept',
  'tickets:update:assigned',
  'tickets:update:all',
  'tickets:assign',
  'tickets:comment',
  'tickets:internal_note',
  'tickets:resolve',

  // ── Knowledge base ──
  'kb:read',
  'kb:manage',

  // ── AI ──
  'ai:chat',
  'ai:recommendations',

  // ── Self-service ──
  'profile:manage',
  'feedback:submit',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const EMPLOYEE: Permission[] = [
  'profile:manage',
  'ai:chat',
  'tickets:create',
  'tickets:read:own',
  'tickets:reply:own',
  'kb:read',
  'feedback:submit',
];

const IT_SUPPORT_AGENT: Permission[] = [
  'profile:manage',
  'organization:read',
  'teams:read',
  'tickets:create',
  'tickets:read:own',
  'tickets:read:assigned',
  'tickets:read:team',
  'tickets:reply:own',
  'tickets:accept',
  'tickets:update:assigned',
  'tickets:comment',
  'tickets:internal_note',
  'tickets:resolve',
  'kb:read',
  'ai:chat',
  'ai:recommendations',
];

const IT_ADMIN: Permission[] = [
  ...IT_SUPPORT_AGENT,
  'organization:update',
  'organization:settings:read',
  'organization:settings:manage',
  'members:read',
  'members:invite',
  'members:update_role',
  'members:update_status',
  'teams:manage',
  'audit:read',
  'analytics:read',
  'tickets:read:all',
  'tickets:update:all',
  'tickets:assign',
  'kb:manage',
  'feedback:submit',
];

/** SUPER_ADMIN gets platform permissions only; inside an organization they act by their membership role. */
const SUPER_ADMIN: Permission[] = [
  'profile:manage',
  'platform:organizations:read',
  'platform:organizations:manage',
  'platform:users:read',
  'platform:users:manage',
  'platform:stats:read',
  'platform:settings:manage',
  'platform:audit:read',
];

export const ROLE_PERMISSIONS: Readonly<Record<MembershipRole, ReadonlySet<Permission>>> = Object.freeze({
  IT_ADMIN: new Set(IT_ADMIN),
  IT_SUPPORT_AGENT: new Set(IT_SUPPORT_AGENT),
  EMPLOYEE: new Set(EMPLOYEE),
});

export const PLATFORM_ROLE_PERMISSIONS: Readonly<Record<PlatformRole, ReadonlySet<Permission>>> = Object.freeze({
  SUPER_ADMIN: new Set(SUPER_ADMIN),
});

export function resolvePermissions(role: MembershipRole | null, platformRole: PlatformRole | null): ReadonlySet<Permission> {
  const set = new Set<Permission>();
  if (role) ROLE_PERMISSIONS[role].forEach((p) => set.add(p));
  if (platformRole) PLATFORM_ROLE_PERMISSIONS[platformRole].forEach((p) => set.add(p));
  return set;
}

export function hasPermission(perms: ReadonlySet<Permission>, ...required: Permission[]): boolean {
  return required.every((p) => perms.has(p));
}

/** Roles an IT_ADMIN may grant through invitations / role changes. */
export const ASSIGNABLE_ROLES = ['IT_ADMIN', 'IT_SUPPORT_AGENT', 'EMPLOYEE'] as const satisfies readonly MembershipRole[];

/** Roles that may belong to support teams. */
export const TEAM_ELIGIBLE_ROLES: readonly MembershipRole[] = ['IT_ADMIN', 'IT_SUPPORT_AGENT'];
