import '../helpers/setup-integration.js';
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { V1, addMember, api, bearer, registerAccount } from '../helpers/api.js';

const setRole = (token: string, membershipId: string, role: string) =>
  api().patch(`${V1}/organizations/current/members/${membershipId}/role`).set(bearer(token)).send({ role });
const setStatus = (token: string, membershipId: string, status: string) =>
  api().patch(`${V1}/organizations/current/members/${membershipId}/status`).set(bearer(token)).send({ status });

describe('member management', () => {
  it('the organization owner cannot be demoted or deactivated by other admins', async () => {
    const owner = await registerAccount();
    const admin = await addMember(owner.organizationId, 'IT_ADMIN');
    expect((await setRole(admin.accessToken, owner.membershipId, 'EMPLOYEE')).status).toBe(403);
    expect((await setStatus(admin.accessToken, owner.membershipId, 'DEACTIVATED')).status).toBe(403);
  });

  it('admins can manage other admins, agents and employees', async () => {
    const owner = await registerAccount();
    const admin = await addMember(owner.organizationId, 'IT_ADMIN');
    const agent = await addMember(owner.organizationId, 'IT_SUPPORT_AGENT');
    const res = await setRole(admin.accessToken, agent.membershipId, 'IT_ADMIN');
    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe('IT_ADMIN');
    expect((await setStatus(owner.accessToken, admin.membershipId, 'DEACTIVATED')).status).toBe(200);
  });

  it('demoting an agent to employee removes them from teams', async () => {
    const owner = await registerAccount();
    const agent = await addMember(owner.organizationId, 'IT_SUPPORT_AGENT');
    const team = await api().post(`${V1}/teams`).set(bearer(owner.accessToken)).send({ name: 'Hardware' });
    await api().post(`${V1}/teams/${team.body.data.id}/members`).set(bearer(owner.accessToken)).send({ membershipId: agent.membershipId });

    expect((await setRole(owner.accessToken, agent.membershipId, 'EMPLOYEE')).status).toBe(200);
    const detail = await api().get(`${V1}/teams/${team.body.data.id}`).set(bearer(owner.accessToken));
    expect(detail.body.data.members).toHaveLength(0);
  });

  it('filters members by role and team', async () => {
    const owner = await registerAccount();
    const agent = await addMember(owner.organizationId, 'IT_SUPPORT_AGENT');
    await addMember(owner.organizationId, 'EMPLOYEE');
    const team = await api().post(`${V1}/teams`).set(bearer(owner.accessToken)).send({ name: 'Apps' });
    await api().post(`${V1}/teams/${team.body.data.id}/members`).set(bearer(owner.accessToken)).send({ membershipId: agent.membershipId });

    const byRole = await api().get(`${V1}/organizations/current/members?role=EMPLOYEE`).set(bearer(owner.accessToken));
    expect(byRole.body.data).toHaveLength(1);
    const byTeam = await api().get(`${V1}/organizations/current/members?teamId=${team.body.data.id}`).set(bearer(owner.accessToken));
    expect(byTeam.body.data.map((m: { id: string }) => m.id)).toEqual([agent.membershipId]);
    expect((await api().get(`${V1}/organizations/current/members?role=SUPER_ADMIN`).set(bearer(owner.accessToken))).status).toBe(400);
  });
});

describe('teams', () => {
  it('admin CRUD with unique names per organization', async () => {
    const owner = await registerAccount();
    const other = await registerAccount();
    const created = await api().post(`${V1}/teams`).set(bearer(owner.accessToken)).send({ name: 'Network', description: 'LAN/WAN' });
    expect(created.status).toBe(201);
    expect((await api().post(`${V1}/teams`).set(bearer(owner.accessToken)).send({ name: 'Network' })).status).toBe(409);
    // same name in another org is fine
    expect((await api().post(`${V1}/teams`).set(bearer(other.accessToken)).send({ name: 'Network' })).status).toBe(201);

    const id = created.body.data.id;
    expect((await api().patch(`${V1}/teams/${id}`).set(bearer(owner.accessToken)).send({ name: 'Networking' })).body.data.name).toBe('Networking');
    expect((await api().delete(`${V1}/teams/${id}`).set(bearer(owner.accessToken))).status).toBe(200);
    expect((await api().get(`${V1}/teams/${id}`).set(bearer(owner.accessToken))).status).toBe(404);
  });

  it('only agents/admins can join teams', async () => {
    const owner = await registerAccount();
    const employee = await addMember(owner.organizationId, 'EMPLOYEE');
    const team = await api().post(`${V1}/teams`).set(bearer(owner.accessToken)).send({ name: 'Desk' });
    const res = await api().post(`${V1}/teams/${team.body.data.id}/members`).set(bearer(owner.accessToken)).send({ membershipId: employee.membershipId });
    expect(res.status).toBe(400);
  });

  it('agents can read teams (and filter to their own) but not manage them', async () => {
    const owner = await registerAccount();
    const agent = await addMember(owner.organizationId, 'IT_SUPPORT_AGENT');
    const t1 = await api().post(`${V1}/teams`).set(bearer(owner.accessToken)).send({ name: 'T1' });
    await api().post(`${V1}/teams`).set(bearer(owner.accessToken)).send({ name: 'T2' });
    await api().post(`${V1}/teams/${t1.body.data.id}/members`).set(bearer(owner.accessToken)).send({ membershipId: agent.membershipId });

    expect((await api().get(`${V1}/teams`).set(bearer(agent.accessToken))).body.data).toHaveLength(2);
    const mine = await api().get(`${V1}/teams?mine=true`).set(bearer(agent.accessToken));
    expect(mine.body.data.map((t: { name: string }) => t.name)).toEqual(['T1']);
    expect((await api().patch(`${V1}/teams/${t1.body.data.id}`).set(bearer(agent.accessToken)).send({ name: 'X' })).status).toBe(403);
    expect((await api().delete(`${V1}/teams/${t1.body.data.id}/members/${agent.membershipId}`).set(bearer(agent.accessToken))).status).toBe(403);
  });

  it('cross-tenant team and membership ids behave as not found (IDOR)', async () => {
    const orgA = await registerAccount();
    const orgB = await registerAccount();
    const agentB = await addMember(orgB.organizationId, 'IT_SUPPORT_AGENT');
    const teamA = await api().post(`${V1}/teams`).set(bearer(orgA.accessToken)).send({ name: 'A-team' });
    const teamB = await api().post(`${V1}/teams`).set(bearer(orgB.accessToken)).send({ name: 'B-team' });

    expect((await api().get(`${V1}/teams/${teamB.body.data.id}`).set(bearer(orgA.accessToken))).status).toBe(404);
    expect((await api().patch(`${V1}/teams/${teamB.body.data.id}`).set(bearer(orgA.accessToken)).send({ name: 'pwned' })).status).toBe(404);
    expect((await api().delete(`${V1}/teams/${teamB.body.data.id}`).set(bearer(orgA.accessToken))).status).toBe(404);
    // add a foreign member into my team
    const add = await api().post(`${V1}/teams/${teamA.body.data.id}/members`).set(bearer(orgA.accessToken)).send({ membershipId: agentB.membershipId });
    expect(add.status).toBe(404);
    expect(await prisma.team.findUnique({ where: { id: teamB.body.data.id } })).not.toBeNull();
  });

  it('the database itself rejects cross-organization team membership rows', async () => {
    const orgA = await registerAccount();
    const orgB = await registerAccount();
    const agentB = await addMember(orgB.organizationId, 'IT_SUPPORT_AGENT');
    const teamA = await api().post(`${V1}/teams`).set(bearer(orgA.accessToken)).send({ name: 'A-team' });
    await expect(
      prisma.teamMember.create({ data: { organizationId: orgA.organizationId, teamId: teamA.body.data.id, membershipId: agentB.membershipId } }),
    ).rejects.toThrow();
  });
});
