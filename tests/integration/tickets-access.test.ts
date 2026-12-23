import '../helpers/setup-integration.js';
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { api } from '../helpers/api.js';
import { T, as, createTicket, setupDesk } from '../helpers/tickets.js';

describe('ticket visibility', () => {
  it('employees see only their own tickets', async () => {
    const d = await setupDesk();
    const mine = await createTicket(d.employee.accessToken);
    const theirs = await createTicket(d.employee2.accessToken);

    const list = await api().get(T).set(as(d.employee));
    expect(list.body.data.map((t: { id: string }) => t.id)).toEqual([mine.id]);
    expect((await api().get(`${T}/${theirs.id}`).set(as(d.employee))).status).toBe(404);
    // filters cannot widen the scope
    const sneaky = await api().get(`${T}?requester=${d.employee2.membershipId}`).set(as(d.employee));
    expect(sneaky.body.data).toHaveLength(0);
  });

  it('admins see every ticket in their organization', async () => {
    const d = await setupDesk();
    await createTicket(d.employee.accessToken);
    await createTicket(d.employee2.accessToken);
    await createTicket(d.otherOrgEmployee.accessToken);
    const list = await api().get(T).set(as(d.admin));
    expect(list.body.meta.pagination.total).toBe(2);
  });

  it('agents see assigned, team-routed and unrouted queue tickets only', async () => {
    const d = await setupDesk();
    const queue = await createTicket(d.employee.accessToken, { subject: 'General queue ticket' });
    const network = await createTicket(d.employee.accessToken, { subject: 'Network team ticket' });
    const assignedToB = await createTicket(d.employee.accessToken, { subject: 'Assigned to agent B' });
    await api().post(`${T}/${network.id}/assign`).set(as(d.admin)).send({ teamId: d.networkTeamId });
    await api().post(`${T}/${assignedToB.id}/assign`).set(as(d.admin)).send({ assigneeMembershipId: d.agentB.membershipId });

    const ids = async (acc: typeof d.agentA) => (await api().get(T).set(as(acc))).body.data.map((t: { id: string }) => t.id).sort();
    expect(await ids(d.agentA)).toEqual([queue.id, network.id].sort());
    expect(await ids(d.agentB)).toEqual([queue.id, assignedToB.id].sort());
    expect((await api().get(`${T}/${network.id}`).set(as(d.agentB))).status).toBe(404);
    expect((await api().get(`${T}/${assignedToB.id}`).set(as(d.agentA))).status).toBe(404);
  });

  it('cross-organization tickets are invisible on every endpoint (IDOR)', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    const outsider = as(d.otherOrgAdmin);
    const checks = [
      api().get(`${T}/${t.id}`).set(outsider),
      api().patch(`${T}/${t.id}`).set(outsider).send({ priority: 'LOW' }),
      api().post(`${T}/${t.id}/assign`).set(outsider).send({ assigneeMembershipId: d.otherOrgAdmin.membershipId }),
      api().patch(`${T}/${t.id}/status`).set(outsider).send({ status: 'CLOSED' }),
      api().post(`${T}/${t.id}/resolve`).set(outsider).send({ resolution: 'pwned by another tenant' }),
      api().post(`${T}/${t.id}/reopen`).set(outsider).send({ reason: 'pwned by another tenant' }),
      api().get(`${T}/${t.id}/comments`).set(outsider),
      api().post(`${T}/${t.id}/comments`).set(outsider).send({ body: 'hi' }),
      api().get(`${T}/${t.id}/activities`).set(outsider),
      api().get(`${T}/${t.id}/attachments`).set(outsider),
    ];
    for (const res of await Promise.all(checks)) expect(res.status).toBe(404);
    expect((await api().get(T).set(outsider)).body.data).toHaveLength(0);
    const untouched = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(untouched.status).toBe('OPEN');
  });
});

describe('ticket action permissions', () => {
  it('employees cannot assign, accept, resolve, change status or add internal notes', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    expect((await api().post(`${T}/${t.id}/assign`).set(as(d.employee)).send({ assigneeMembershipId: d.agentA.membershipId })).status).toBe(403);
    expect((await api().post(`${T}/${t.id}/accept`).set(as(d.employee))).status).toBe(403);
    expect((await api().post(`${T}/${t.id}/resolve`).set(as(d.employee)).send({ resolution: 'I fixed it myself somehow' })).status).toBe(403);
    expect((await api().patch(`${T}/${t.id}/status`).set(as(d.employee)).send({ status: 'PENDING' })).status).toBe(403);
    expect((await api().post(`${T}/${t.id}/comments`).set(as(d.employee)).send({ body: 'secret', isInternal: true })).status).toBe(403);
  });

  it('agents can only update/resolve tickets assigned to them', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    await api().post(`${T}/${t.id}/assign`).set(as(d.admin)).send({ teamId: d.networkTeamId, assigneeMembershipId: d.agentA.membershipId });
    // agentC is in the same team: can see and comment, but not change or resolve
    expect((await api().get(`${T}/${t.id}`).set(as(d.agentC))).status).toBe(200);
    expect((await api().post(`${T}/${t.id}/comments`).set(as(d.agentC)).send({ body: 'I can help here' })).status).toBe(201);
    expect((await api().patch(`${T}/${t.id}/status`).set(as(d.agentC)).send({ status: 'PENDING' })).status).toBe(403);
    expect((await api().post(`${T}/${t.id}/resolve`).set(as(d.agentC)).send({ resolution: 'Not my ticket though' })).status).toBe(403);
    expect((await api().patch(`${T}/${t.id}`).set(as(d.agentC)).send({ priority: 'CRITICAL' })).status).toBe(403);
    // agents cannot assign at all
    expect((await api().post(`${T}/${t.id}/assign`).set(as(d.agentA)).send({ assigneeMembershipId: d.agentC.membershipId })).status).toBe(403);
  });

  it('assignment is validated: role, status, team membership, tenant', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    const assign = (body: Record<string, unknown>) => api().post(`${T}/${t.id}/assign`).set(as(d.admin)).send(body);
    expect((await assign({ assigneeMembershipId: d.employee2.membershipId })).status).toBe(400);
    expect((await assign({ assigneeMembershipId: d.otherOrgAdmin.membershipId })).status).toBe(400);
    expect((await assign({ teamId: d.networkTeamId, assigneeMembershipId: d.agentB.membershipId })).status).toBe(400);
    expect((await assign({ teamId: '00000000-0000-4000-8000-000000000000' })).status).toBe(400);
    expect((await assign({ teamId: d.networkTeamId, assigneeMembershipId: d.agentA.membershipId })).status).toBe(200);
  });

  it('only one agent wins a race to accept a ticket', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    const [r1, r2] = await Promise.all([
      api().post(`${T}/${t.id}/accept`).set(as(d.agentA)),
      api().post(`${T}/${t.id}/accept`).set(as(d.agentB)),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
  });

  it('agents cannot accept tickets routed to a team they are not in', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    await api().post(`${T}/${t.id}/assign`).set(as(d.admin)).send({ teamId: d.networkTeamId });
    expect((await api().post(`${T}/${t.id}/accept`).set(as(d.agentB))).status).toBe(404);
    expect((await api().post(`${T}/${t.id}/accept`).set(as(d.agentC))).status).toBe(200);
  });

  it('rejects unknown fields (e.g. smuggled requester or organization)', async () => {
    const d = await setupDesk();
    const res = await api()
      .post(T)
      .set(as(d.employee))
      .send({
        subject: 'Printer jam on floor 3',
        description: 'Paper is stuck in tray 2 again.',
        category: 'HARDWARE',
        requesterMembershipId: d.employee2.membershipId,
        organizationId: d.otherOrgAdmin.organizationId,
      });
    expect(res.status).toBe(400);
  });
});

describe('search, filtering, sorting, pagination', () => {
  it('filters by status/priority/category/assignee/team, searches by text and number, sorts and paginates', async () => {
    const d = await setupDesk();
    const a = await createTicket(d.employee.accessToken, { subject: 'Outlook crashes on start', category: 'EMAIL', priority: 'LOW' });
    const b = await createTicket(d.employee.accessToken, { subject: 'Cannot reach file server', category: 'NETWORK', priority: 'CRITICAL' });
    const c = await createTicket(d.employee2.accessToken, { subject: 'Need access to finance share', category: 'ACCESS_MANAGEMENT', priority: 'HIGH' });
    await api().post(`${T}/${b.id}/assign`).set(as(d.admin)).send({ teamId: d.networkTeamId, assigneeMembershipId: d.agentA.membershipId });

    const q = async (qs: string, acc = d.admin) => api().get(`${T}?${qs}`).set(as(acc));
    const ids = (res: { body: { data: { id: string }[] } }) => res.body.data.map((t) => t.id);

    expect(ids(await q('category=EMAIL,NETWORK')).sort()).toEqual([a.id, b.id].sort());
    expect(ids(await q('priority=CRITICAL'))).toEqual([b.id]);
    expect(ids(await q('assignee=none')).sort()).toEqual([a.id, c.id].sort());
    expect(ids(await q('assignee=me', d.agentA))).toEqual([b.id]);
    expect(ids(await q(`team=${d.networkTeamId}`))).toEqual([b.id]);
    expect(ids(await q('search=outlook'))).toEqual([a.id]);
    expect(ids(await q(`search=${c.ticketNumber}`))).toEqual([c.id]);
    expect(ids(await q('search=3'))).toEqual([c.id]);
    expect(ids(await q('requester=me', d.employee2))).toEqual([c.id]);

    const byPriority = await q('sortBy=priority&sortOrder=desc');
    expect(byPriority.body.data.map((t: { priority: string }) => t.priority)).toEqual(['CRITICAL', 'HIGH', 'LOW']);

    const page = await q('limit=2&page=2&sortBy=number&sortOrder=asc');
    expect(ids(page)).toEqual([c.id]);
    expect(page.body.meta.pagination).toMatchObject({ page: 2, limit: 2, total: 3, totalPages: 2, hasPrevPage: true, hasNextPage: false });

    expect((await q('sortBy=description')).status).toBe(400);
    expect((await q('status=DELETED')).status).toBe(400);
    expect((await q('limit=500')).status).toBe(400);
  });

  it('overdue / SLA-breached filters', async () => {
    const d = await setupDesk();
    const late = await createTicket(d.employee.accessToken);
    await createTicket(d.employee.accessToken);
    await prisma.ticket.update({ where: { id: late.id }, data: { dueAt: new Date(Date.now() - 60_000) } });
    const res = await api().get(`${T}?overdue=true`).set(as(d.admin));
    expect(res.body.data.map((t: { id: string }) => t.id)).toEqual([late.id]);
    expect(res.body.data[0].sla.resolutionBreached).toBe(true);
  });
});
