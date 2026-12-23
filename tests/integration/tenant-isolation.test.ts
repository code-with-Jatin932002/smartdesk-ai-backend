import '../helpers/setup-integration.js';
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { V1, api, addMember, bearer, login, registerAccount } from '../helpers/api.js';

describe('multi-tenant isolation', () => {
  it('each organization only sees its own members', async () => {
    const orgA = await registerAccount({ organizationName: 'Org A' });
    const orgB = await registerAccount({ organizationName: 'Org B' });
    await addMember(orgA.organizationId);
    await addMember(orgB.organizationId);
    await addMember(orgB.organizationId);

    const a = await api().get(`${V1}/organizations/current/members`).set(bearer(orgA.accessToken));
    const b = await api().get(`${V1}/organizations/current/members`).set(bearer(orgB.accessToken));
    expect(a.status).toBe(200);
    expect(a.body.data).toHaveLength(2);
    expect(b.body.data).toHaveLength(3);
    expect(a.body.meta.pagination).toMatchObject({ total: 2, page: 1 });
    const aUserIds = a.body.data.map((m: { user: { id: string } }) => m.user.id);
    expect(aUserIds).not.toContain(orgB.userId);
  });

  it("returns 404 (not 403) when accessing another org's member by id (IDOR)", async () => {
    const orgA = await registerAccount({ organizationName: 'Org A' });
    const orgB = await registerAccount({ organizationName: 'Org B' });
    const victim = await addMember(orgB.organizationId);

    const read = await api().get(`${V1}/organizations/current/members/${victim.membershipId}`).set(bearer(orgA.accessToken));
    expect(read.status).toBe(404);

    const write = await api()
      .patch(`${V1}/organizations/current/members/${victim.membershipId}/status`)
      .set(bearer(orgA.accessToken))
      .send({ status: 'DEACTIVATED' });
    expect(write.status).toBe(404);

    const untouched = await prisma.membership.findUniqueOrThrow({ where: { id: victim.membershipId } });
    expect(untouched.status).toBe('ACTIVE');
  });

  it('ignores organizationId smuggled through query or body', async () => {
    const orgA = await registerAccount({ organizationName: 'Org A' });
    const orgB = await registerAccount({ organizationName: 'Org B' });

    const viaQuery = await api()
      .get(`${V1}/organizations/current/members?organizationId=${orgB.organizationId}`)
      .set(bearer(orgA.accessToken));
    expect(viaQuery.status).toBe(200);
    expect(viaQuery.body.data.every((m: { user: { id: string } }) => m.user.id !== orgB.userId)).toBe(true);

    const viaBody = await api()
      .patch(`${V1}/organizations/current`)
      .set(bearer(orgA.accessToken))
      .send({ name: 'Renamed', organizationId: orgB.organizationId });
    expect(viaBody.status).toBe(400);

    const current = await api().get(`${V1}/organizations/current`).set(bearer(orgA.accessToken));
    expect(current.body.data.id).toBe(orgA.organizationId);
  });

  it('a token cannot be re-bound to another organization', async () => {
    const orgA = await registerAccount({ organizationName: 'Org A' });
    const orgB = await registerAccount({ organizationName: 'Org B' });
    // Tamper: point A's session at org B in the DB – auth must reject the token/session mismatch.
    await prisma.session.updateMany({ where: { userId: orgA.userId }, data: { organizationId: orgB.organizationId } });
    const res = await api().get(`${V1}/organizations/current`).set(bearer(orgA.accessToken));
    expect(res.status).toBe(401);
  });

  it('role guard: employees cannot list or manage members', async () => {
    const org = await registerAccount();
    const employee = await addMember(org.organizationId, 'EMPLOYEE');
    expect((await api().get(`${V1}/organizations/current/members`).set(bearer(employee.accessToken))).status).toBe(403);
    expect(
      (await api().patch(`${V1}/organizations/current`).set(bearer(employee.accessToken)).send({ name: 'Hacked' })).status,
    ).toBe(403);
  });
});

describe('account activation / deactivation', () => {
  it('deactivating a member kills their sessions immediately and blocks login', async () => {
    const org = await registerAccount();
    const agent = await addMember(org.organizationId, 'IT_SUPPORT_AGENT');

    const res = await api()
      .patch(`${V1}/organizations/current/members/${agent.membershipId}/status`)
      .set(bearer(org.accessToken))
      .send({ status: 'DEACTIVATED' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('DEACTIVATED');

    expect((await api().get(`${V1}/users/me`).set(bearer(agent.accessToken))).status).toBe(401);
    expect((await api().post(`${V1}/auth/refresh`).set('Cookie', agent.cookie)).status).toBe(401);
    expect((await login(agent.email)).status).toBe(403);

    const reactivate = await api()
      .patch(`${V1}/organizations/current/members/${agent.membershipId}/status`)
      .set(bearer(org.accessToken))
      .send({ status: 'ACTIVE' });
    expect(reactivate.status).toBe(200);
    expect((await login(agent.email)).status).toBe(200);
  });

  it('other IT admins cannot deactivate the owner, and nobody can deactivate themselves', async () => {
    const org = await registerAccount();
    const admin = await addMember(org.organizationId, 'IT_ADMIN');

    const vsOwner = await api()
      .patch(`${V1}/organizations/current/members/${org.membershipId}/status`)
      .set(bearer(admin.accessToken))
      .send({ status: 'DEACTIVATED' });
    expect(vsOwner.status).toBe(403);

    const self = await api()
      .patch(`${V1}/organizations/current/members/${org.membershipId}/status`)
      .set(bearer(org.accessToken))
      .send({ status: 'DEACTIVATED' });
    expect(self.status).toBe(400);
  });

  it('a globally deactivated user cannot log in or refresh', async () => {
    const acc = await registerAccount();
    await prisma.user.update({ where: { id: acc.userId }, data: { isActive: false } });
    expect((await login(acc.email)).status).toBe(403);
    expect((await api().post(`${V1}/auth/refresh`).set('Cookie', acc.cookie)).status).toBe(401);
    expect((await api().get(`${V1}/users/me`).set(bearer(acc.accessToken))).status).toBe(401);
  });
});
