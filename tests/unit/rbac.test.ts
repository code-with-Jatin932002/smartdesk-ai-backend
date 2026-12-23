import { describe, expect, it } from 'vitest';
import {
  PERMISSIONS,
  PLATFORM_ROLE_PERMISSIONS,
  ROLE_PERMISSIONS,
  resolvePermissions,
  type Permission,
} from '../../src/modules/rbac/permissions.js';
import {
  canAcceptTicket,
  canAddInternalNote,
  canAssignTicket,
  canReplyToTicket,
  canResolveTicket,
  canUpdateTicket,
  canViewTicket,
  resolveTicketScope,
  ticketScopeToWhere,
  type TicketAccessSubject,
} from '../../src/modules/rbac/ticket-access.policy.js';
import type { MembershipRole } from '../../src/generated/prisma/enums.js';
import type { TenantAuthContext } from '../../src/types/auth.js';

const ORG = 'org-1';
const OTHER_ORG = 'org-2';

function ctx(role: MembershipRole, membershipId = `m-${role}`): TenantAuthContext {
  return {
    userId: `u-${role}`,
    sessionId: 's',
    emailVerified: true,
    platformRole: null,
    organizationId: ORG,
    membershipId,
    role,
    isOwner: false,
    permissions: resolvePermissions(role, null),
  };
}

const admin = ctx('IT_ADMIN');
const agent = ctx('IT_SUPPORT_AGENT');
const employee = ctx('EMPLOYEE');

const ticket = (over: Partial<TicketAccessSubject> = {}): TicketAccessSubject => ({
  organizationId: ORG,
  requesterMembershipId: 'm-someone',
  assigneeMembershipId: null,
  teamId: null,
  ...over,
});

describe('permission matrix', () => {
  it('every permission is granted to at least one role (no dead permissions)', () => {
    const granted = new Set<Permission>();
    Object.values(ROLE_PERMISSIONS).forEach((s) => s.forEach((p) => granted.add(p)));
    Object.values(PLATFORM_ROLE_PERMISSIONS).forEach((s) => s.forEach((p) => granted.add(p)));
    expect(PERMISSIONS.filter((p) => !granted.has(p))).toEqual([]);
  });

  it('EMPLOYEE has only self-service permissions', () => {
    const p = ROLE_PERMISSIONS.EMPLOYEE;
    for (const allowed of ['profile:manage', 'ai:chat', 'tickets:create', 'tickets:read:own', 'tickets:reply:own', 'feedback:submit'] as const) {
      expect(p.has(allowed)).toBe(true);
    }
    for (const denied of ['tickets:read:all', 'tickets:read:assigned', 'tickets:internal_note', 'members:read', 'kb:manage', 'teams:read'] as const) {
      expect(p.has(denied)).toBe(false);
    }
  });

  it('IT_SUPPORT_AGENT works tickets but cannot administer', () => {
    const p = ROLE_PERMISSIONS.IT_SUPPORT_AGENT;
    for (const allowed of ['tickets:read:assigned', 'tickets:read:team', 'tickets:accept', 'tickets:internal_note', 'tickets:resolve', 'ai:recommendations'] as const) {
      expect(p.has(allowed)).toBe(true);
    }
    for (const denied of ['tickets:read:all', 'tickets:assign', 'members:invite', 'teams:manage', 'kb:manage', 'organization:settings:manage', 'audit:read'] as const) {
      expect(p.has(denied)).toBe(false);
    }
  });

  it('IT_ADMIN manages the organization', () => {
    const p = ROLE_PERMISSIONS.IT_ADMIN;
    for (const allowed of ['members:invite', 'members:update_role', 'teams:manage', 'tickets:read:all', 'tickets:assign', 'kb:manage', 'organization:settings:manage', 'analytics:read', 'audit:read'] as const) {
      expect(p.has(allowed)).toBe(true);
    }
  });

  it('no organization role has platform permissions', () => {
    for (const set of Object.values(ROLE_PERMISSIONS)) {
      expect([...set].filter((p) => p.startsWith('platform:'))).toEqual([]);
    }
  });

  it('SUPER_ADMIN has platform permissions but no tenant permissions by itself', () => {
    const p = resolvePermissions(null, 'SUPER_ADMIN');
    expect(p.has('platform:organizations:manage')).toBe(true);
    expect(p.has('members:read')).toBe(false);
    expect(p.has('tickets:read:all')).toBe(false);
  });
});

describe('ticket access policy', () => {
  it('admins see every ticket in their organization only', () => {
    expect(resolveTicketScope(admin, [])).toEqual({ kind: 'all' });
    expect(canViewTicket(admin, ticket(), [])).toBe(true);
    expect(canViewTicket(admin, ticket({ organizationId: OTHER_ORG }), [])).toBe(false);
  });

  it('employees see only their own tickets', () => {
    expect(canViewTicket(employee, ticket({ requesterMembershipId: employee.membershipId }), [])).toBe(true);
    expect(canViewTicket(employee, ticket(), [])).toBe(false);
    expect(canViewTicket(employee, ticket({ teamId: 'team-a' }), ['team-a'])).toBe(false); // no team access
    expect(ticketScopeToWhere(resolveTicketScope(employee, []))).toEqual({ OR: [{ requesterMembershipId: employee.membershipId }] });
  });

  it('agents see assigned, team and own tickets', () => {
    expect(canViewTicket(agent, ticket({ assigneeMembershipId: agent.membershipId }), [])).toBe(true);
    expect(canViewTicket(agent, ticket({ teamId: 'team-a' }), ['team-a'])).toBe(true);
    expect(canViewTicket(agent, ticket({ teamId: 'team-b' }), ['team-a'])).toBe(false);
    // general queue: unassigned + unrouted is visible, someone else's unrouted ticket is not
    expect(canViewTicket(agent, ticket(), ['team-a'])).toBe(true);
    expect(canViewTicket(agent, ticket({ assigneeMembershipId: 'm-other' }), ['team-a'])).toBe(false);
    expect(ticketScopeToWhere(resolveTicketScope(agent, ['team-a']))).toEqual({
      OR: [
        { requesterMembershipId: agent.membershipId },
        { assigneeMembershipId: agent.membershipId },
        { teamId: { in: ['team-a'] } },
        { assigneeMembershipId: null, teamId: null },
      ],
    });
  });

  it('agents update/resolve only tickets assigned to them; admins any', () => {
    const mine = ticket({ assigneeMembershipId: agent.membershipId });
    const theirs = ticket({ assigneeMembershipId: 'm-other' });
    expect(canUpdateTicket(agent, mine)).toBe(true);
    expect(canResolveTicket(agent, mine)).toBe(true);
    expect(canUpdateTicket(agent, theirs)).toBe(false);
    expect(canResolveTicket(agent, theirs)).toBe(false);
    expect(canUpdateTicket(admin, theirs)).toBe(true);
    expect(canUpdateTicket(employee, ticket({ requesterMembershipId: employee.membershipId }))).toBe(false);
  });

  it('agents can accept unassigned tickets in their queues only', () => {
    expect(canAcceptTicket(agent, ticket({ teamId: 'team-a' }), ['team-a'])).toBe(true);
    expect(canAcceptTicket(agent, ticket({ teamId: null }), [])).toBe(true);
    expect(canAcceptTicket(agent, ticket({ teamId: 'team-b' }), ['team-a'])).toBe(false);
    expect(canAcceptTicket(agent, ticket({ assigneeMembershipId: 'm-other' }), [])).toBe(false);
    expect(canAcceptTicket(employee, ticket(), [])).toBe(false);
  });

  it('internal notes and assignment are staff-only', () => {
    const own = ticket({ requesterMembershipId: employee.membershipId });
    expect(canAddInternalNote(employee, own, [])).toBe(false);
    expect(canReplyToTicket(employee, own, [])).toBe(true);
    expect(canAddInternalNote(agent, ticket({ assigneeMembershipId: agent.membershipId }), [])).toBe(true);
    expect(canAssignTicket(agent, ticket())).toBe(false);
    expect(canAssignTicket(admin, ticket())).toBe(true);
    expect(canAssignTicket(admin, ticket({ organizationId: OTHER_ORG }))).toBe(false);
  });
});
