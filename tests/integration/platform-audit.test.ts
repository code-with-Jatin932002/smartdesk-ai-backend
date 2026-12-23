import '../helpers/setup-integration.js';
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { PASSWORD, V1, addMember, api, bearer, createSuperAdmin, login, registerAccount, uniqueEmail } from '../helpers/api.js';

describe('SUPER_ADMIN platform management', () => {
  it('super admin can log in without an organization and gets only platform permissions', async () => {
    const root = await createSuperAdmin();
    expect(root.body.organization).toBeNull();
    expect(root.body.permissions).toContain('platform:stats:read');
    expect(root.body.permissions).not.toContain('members:read');
    // tenant routes need an organization context
    expect((await api().get(`${V1}/organizations/current`).set(bearer(root.accessToken))).status).toBe(403);
    expect((await api().get(`${V1}/teams`).set(bearer(root.accessToken))).status).toBe(403);
  });

  it('platform routes require a verified email', async () => {
    const root = await createSuperAdmin({ verified: false });
    expect((await api().get(`${V1}/platform/stats`).set(bearer(root.accessToken))).status).toBe(403);
  });

  it('reports platform statistics and lists organizations/users', async () => {
    const root = await createSuperAdmin();
    const org = await registerAccount({ organizationName: 'Contoso' });
    await addMember(org.organizationId, 'IT_SUPPORT_AGENT');

    const stats = await api().get(`${V1}/platform/stats`).set(bearer(root.accessToken));
    expect(stats.status).toBe(200);
    expect(stats.body.data.organizations.total).toBe(1);
    expect(stats.body.data.users.total).toBe(3);
    expect(stats.body.data.activeMembershipsByRole).toMatchObject({ IT_ADMIN: 1, IT_SUPPORT_AGENT: 1 });

    const orgs = await api().get(`${V1}/platform/organizations?search=contoso`).set(bearer(root.accessToken));
    expect(orgs.body.data).toHaveLength(1);
    const detail = await api().get(`${V1}/platform/organizations/${org.organizationId}`).set(bearer(root.accessToken));
    expect(detail.body.data.owner.email).toBe(org.email);

    const users = await api().get(`${V1}/platform/users`).set(bearer(root.accessToken));
    expect(users.body.meta.pagination.total).toBe(3);
    expect(JSON.stringify(users.body)).not.toMatch(/passwordHash|argon2/);
  });

  it('deactivating an organization signs out its users and blocks login', async () => {
    const root = await createSuperAdmin();
    const org = await registerAccount();
    const res = await api().patch(`${V1}/platform/organizations/${org.organizationId}/status`).set(bearer(root.accessToken)).send({ isActive: false });
    expect(res.status).toBe(200);
    expect((await api().get(`${V1}/users/me`).set(bearer(org.accessToken))).status).toBe(401);
    expect((await login(org.email)).status).toBe(403);

    await api().patch(`${V1}/platform/organizations/${org.organizationId}/status`).set(bearer(root.accessToken)).send({ isActive: true });
    expect((await login(org.email)).status).toBe(200);
  });

  it('deactivating a user signs them out everywhere; self and other super admins are protected', async () => {
    const root = await createSuperAdmin();
    const root2 = await createSuperAdmin();
    const org = await registerAccount();

    expect((await api().patch(`${V1}/platform/users/${org.userId}/status`).set(bearer(root.accessToken)).send({ isActive: false })).status).toBe(200);
    expect((await api().get(`${V1}/users/me`).set(bearer(org.accessToken))).status).toBe(401);
    expect((await login(org.email)).status).toBe(403);

    expect((await api().patch(`${V1}/platform/users/${root.userId}/status`).set(bearer(root.accessToken)).send({ isActive: false })).status).toBe(400);
    expect((await api().patch(`${V1}/platform/users/${root2.userId}/status`).set(bearer(root.accessToken)).send({ isActive: false })).status).toBe(403);
  });

  it('global configuration: allow-listed keys only, and registration can be disabled', async () => {
    const root = await createSuperAdmin();
    expect((await api().patch(`${V1}/platform/settings`).set(bearer(root.accessToken)).send({ 'debug.enabled': true })).status).toBe(400);

    const res = await api().patch(`${V1}/platform/settings`).set(bearer(root.accessToken)).send({ 'registration.enabled': false });
    expect(res.status).toBe(200);
    expect(res.body.data['registration.enabled']).toBe(false);

    const reg = await api()
      .post(`${V1}/auth/register`)
      .send({ organizationName: 'Late Co', firstName: 'L', lastName: 'C', email: uniqueEmail(), password: PASSWORD });
    expect(reg.status).toBe(403);
  });

  it('an IT_ADMIN who is also SUPER_ADMIN keeps both permission sets', async () => {
    const both = await createSuperAdmin({ withOrganization: true });
    expect((await api().get(`${V1}/platform/stats`).set(bearer(both.accessToken))).status).toBe(200);
    expect((await api().get(`${V1}/organizations/current/members`).set(bearer(both.accessToken))).status).toBe(200);
  });
});

describe('audit logs', () => {
  it('records administrative actions with actor, target and request metadata', async () => {
    const owner = await registerAccount();
    const agent = await addMember(owner.organizationId, 'IT_SUPPORT_AGENT');
    await api().patch(`${V1}/organizations/current/members/${agent.membershipId}/role`).set(bearer(owner.accessToken)).send({ role: 'EMPLOYEE' });
    await api().patch(`${V1}/organizations/current/members/${agent.membershipId}/status`).set(bearer(owner.accessToken)).send({ status: 'DEACTIVATED' });
    await api().post(`${V1}/organizations/current/invitations`).set(bearer(owner.accessToken)).send({ email: uniqueEmail(), role: 'EMPLOYEE' });
    await api().patch(`${V1}/organizations/current/settings`).set(bearer(owner.accessToken)).send({ ai: { autoReplyEnabled: true } });

    const res = await api().get(`${V1}/organizations/current/audit-logs`).set(bearer(owner.accessToken));
    expect(res.status).toBe(200);
    const actions = res.body.data.map((e: { action: string }) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['organization.created', 'member.role_changed', 'member.deactivated', 'member.invited', 'organization.settings_updated']),
    );
    const roleChange = res.body.data.find((e: { action: string }) => e.action === 'member.role_changed');
    expect(roleChange.actor.id).toBe(owner.userId);
    expect(roleChange.metadata).toMatchObject({ from: 'IT_SUPPORT_AGENT', to: 'EMPLOYEE' });

    const filtered = await api().get(`${V1}/organizations/current/audit-logs?action=member.deactivated`).set(bearer(owner.accessToken));
    expect(filtered.body.data).toHaveLength(1);
  });

  it('never stores secrets in audit metadata', async () => {
    const owner = await registerAccount();
    await api().post(`${V1}/organizations/current/invitations`).set(bearer(owner.accessToken)).send({ email: uniqueEmail(), role: 'EMPLOYEE' });
    const rows = await prisma.auditLog.findMany();
    expect(JSON.stringify(rows)).not.toMatch(/token|password|hash/i);
  });

  it('organization audit logs are tenant-isolated', async () => {
    const orgA = await registerAccount();
    const orgB = await registerAccount();
    await api().patch(`${V1}/organizations/current`).set(bearer(orgB.accessToken)).send({ name: 'B renamed' });
    const res = await api().get(`${V1}/organizations/current/audit-logs`).set(bearer(orgA.accessToken));
    expect(res.body.data.every((e: { organizationId: string }) => e.organizationId === orgA.organizationId)).toBe(true);
    const smuggled = await api().get(`${V1}/organizations/current/audit-logs?organizationId=${orgB.organizationId}`).set(bearer(orgA.accessToken));
    expect(smuggled.body.data.every((e: { organizationId: string }) => e.organizationId === orgA.organizationId)).toBe(true);
  });

  it('platform audit log shows platform actions to super admins', async () => {
    const root = await createSuperAdmin();
    const org = await registerAccount();
    await api().patch(`${V1}/platform/organizations/${org.organizationId}/status`).set(bearer(root.accessToken)).send({ isActive: false });
    const res = await api().get(`${V1}/platform/audit-logs?action=platform.organization_deactivated`).set(bearer(root.accessToken));
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].actor.id).toBe(root.userId);
  });
});

describe('organization SLA & AI settings', () => {
  it('returns defaults, merges partial updates and validates values', async () => {
    const owner = await registerAccount();
    const initial = await api().get(`${V1}/organizations/current/settings`).set(bearer(owner.accessToken));
    expect(initial.body.data.sla.critical).toEqual({ firstResponseMinutes: 15, resolutionMinutes: 240 });

    const updated = await api()
      .patch(`${V1}/organizations/current/settings`)
      .set(bearer(owner.accessToken))
      .send({ sla: { high: { firstResponseMinutes: 30, resolutionMinutes: 300 } }, ai: { confidenceThreshold: 0.9 } });
    expect(updated.status).toBe(200);
    expect(updated.body.data.sla.high).toEqual({ firstResponseMinutes: 30, resolutionMinutes: 300 });
    expect(updated.body.data.sla.critical.firstResponseMinutes).toBe(15);
    expect(updated.body.data.ai.confidenceThreshold).toBe(0.9);

    const invalid = await api()
      .patch(`${V1}/organizations/current/settings`)
      .set(bearer(owner.accessToken))
      .send({ sla: { low: { firstResponseMinutes: 600, resolutionMinutes: 60 } } });
    expect(invalid.status).toBe(400);
    expect((await api().patch(`${V1}/organizations/current/settings`).set(bearer(owner.accessToken)).send({ ai: { evil: true } })).status).toBe(400);
  });
});
