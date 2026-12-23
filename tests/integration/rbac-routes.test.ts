import '../helpers/setup-integration.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { V1, addMember, api, bearer, createSuperAdmin, registerAccount, type TestAccount } from '../helpers/api.js';

type Role = 'IT_ADMIN' | 'IT_SUPPORT_AGENT' | 'EMPLOYEE' | 'SUPER_ADMIN';

interface Case {
  name: string;
  method: 'get' | 'post' | 'patch' | 'delete';
  path: string;
  body?: Record<string, unknown>;
  allowed: Role[];
}

// Route-level matrix. "allowed" = not 401/403. Everyone else must get 403.
const CASES: Case[] = [
  { name: 'read own profile', method: 'get', path: '/users/me', allowed: ['IT_ADMIN', 'IT_SUPPORT_AGENT', 'EMPLOYEE', 'SUPER_ADMIN'] },
  { name: 'read permissions', method: 'get', path: '/users/me/permissions', allowed: ['IT_ADMIN', 'IT_SUPPORT_AGENT', 'EMPLOYEE', 'SUPER_ADMIN'] },
  { name: 'read organization', method: 'get', path: '/organizations/current', allowed: ['IT_ADMIN', 'IT_SUPPORT_AGENT'] },
  { name: 'update organization', method: 'patch', path: '/organizations/current', body: { name: 'Renamed Org' }, allowed: ['IT_ADMIN'] },
  { name: 'read SLA/AI settings', method: 'get', path: '/organizations/current/settings', allowed: ['IT_ADMIN'] },
  { name: 'update SLA/AI settings', method: 'patch', path: '/organizations/current/settings', body: { ai: { chatbotEnabled: false } }, allowed: ['IT_ADMIN'] },
  { name: 'list members', method: 'get', path: '/organizations/current/members', allowed: ['IT_ADMIN'] },
  { name: 'list invitations', method: 'get', path: '/organizations/current/invitations', allowed: ['IT_ADMIN'] },
  { name: 'invite', method: 'post', path: '/organizations/current/invitations', body: { email: 'new.hire@example.com', role: 'EMPLOYEE' }, allowed: ['IT_ADMIN'] },
  { name: 'org audit log', method: 'get', path: '/organizations/current/audit-logs', allowed: ['IT_ADMIN'] },
  { name: 'list teams', method: 'get', path: '/teams', allowed: ['IT_ADMIN', 'IT_SUPPORT_AGENT'] },
  { name: 'create team', method: 'post', path: '/teams', body: { name: 'Network' }, allowed: ['IT_ADMIN'] },
  { name: 'platform stats', method: 'get', path: '/platform/stats', allowed: ['SUPER_ADMIN'] },
  { name: 'platform organizations', method: 'get', path: '/platform/organizations', allowed: ['SUPER_ADMIN'] },
  { name: 'platform users', method: 'get', path: '/platform/users', allowed: ['SUPER_ADMIN'] },
  { name: 'platform settings', method: 'get', path: '/platform/settings', allowed: ['SUPER_ADMIN'] },
  { name: 'platform audit log', method: 'get', path: '/platform/audit-logs', allowed: ['SUPER_ADMIN'] },
];

let tokens: Record<Role, string>;

beforeEach(async () => {
  const owner: TestAccount = await registerAccount();
  const agent = await addMember(owner.organizationId, 'IT_SUPPORT_AGENT');
  const employee = await addMember(owner.organizationId, 'EMPLOYEE');
  const superAdmin = await createSuperAdmin(); // no organization
  tokens = { IT_ADMIN: owner.accessToken, IT_SUPPORT_AGENT: agent.accessToken, EMPLOYEE: employee.accessToken, SUPER_ADMIN: superAdmin.accessToken };
});

describe('role-based route protection (backend-enforced)', () => {
  for (const c of CASES) {
    it(`${c.method.toUpperCase()} ${c.path} – ${c.name}`, async () => {
      for (const role of Object.keys(tokens) as Role[]) {
        let req = api()[c.method](`${V1}${c.path}`).set(bearer(tokens[role]));
        if (c.body) req = req.send(c.body);
        const res = await req;
        if (c.allowed.includes(role)) {
          expect([401, 403], `${role} should be allowed on ${c.path}, got ${res.status}`).not.toContain(res.status);
        } else {
          expect(res.status, `${role} should be denied on ${c.path}`).toBe(403);
          expect(res.body.error.code).toBe('FORBIDDEN');
        }
      }
    });
  }

  it('unauthenticated requests get 401 on every protected route', async () => {
    for (const c of CASES) {
      const res = await api()[c.method](`${V1}${c.path}`).send(c.body ?? {});
      expect(res.status, c.path).toBe(401);
    }
  });

  it('exposes the effective permissions for UI hints', async () => {
    const res = await api().get(`${V1}/users/me/permissions`).set(bearer(tokens.EMPLOYEE));
    expect(res.body.data.role).toBe('EMPLOYEE');
    expect(res.body.data.permissions).toContain('tickets:create');
    expect(res.body.data.permissions).not.toContain('tickets:read:all');
  });
});

describe('role changes take effect immediately (no stale token privileges)', () => {
  it('promotion and demotion apply to the existing access token', async () => {
    const owner = await registerAccount();
    const emp = await addMember(owner.organizationId, 'EMPLOYEE');
    const listMembers = () => api().get(`${V1}/organizations/current/members`).set(bearer(emp.accessToken));

    expect((await listMembers()).status).toBe(403);
    await api().patch(`${V1}/organizations/current/members/${emp.membershipId}/role`).set(bearer(owner.accessToken)).send({ role: 'IT_ADMIN' });
    expect((await listMembers()).status).toBe(200);
    await api().patch(`${V1}/organizations/current/members/${emp.membershipId}/role`).set(bearer(owner.accessToken)).send({ role: 'EMPLOYEE' });
    expect((await listMembers()).status).toBe(403);
  });

  it('cannot escalate own privileges or grant SUPER_ADMIN', async () => {
    const owner = await registerAccount();
    const admin = await addMember(owner.organizationId, 'IT_ADMIN');
    const self = await api()
      .patch(`${V1}/organizations/current/members/${admin.membershipId}/role`)
      .set(bearer(admin.accessToken))
      .send({ role: 'EMPLOYEE' });
    expect(self.status).toBe(400);

    const emp = await addMember(owner.organizationId, 'EMPLOYEE');
    const superRole = await api()
      .patch(`${V1}/organizations/current/members/${emp.membershipId}/role`)
      .set(bearer(owner.accessToken))
      .send({ role: 'SUPER_ADMIN' });
    expect(superRole.status).toBe(400);
    const sneaky = await api().patch(`${V1}/users/me`).set(bearer(emp.accessToken)).send({ platformRole: 'SUPER_ADMIN' });
    expect(sneaky.status).toBe(400);
  });
});
