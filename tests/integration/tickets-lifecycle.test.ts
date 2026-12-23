import '../helpers/setup-integration.js';
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { autoCloseResolvedTickets } from '../../src/jobs/auto-close-tickets.job.js';
import { V1, api } from '../helpers/api.js';
import { T, as, createTicket, setupDesk } from '../helpers/tickets.js';

describe('complete ticket lifecycle', () => {
  it('create → route → accept → comment/note → pending → reply → resolve → reopen → resolve → close', async () => {
    const d = await setupDesk();

    // 1. Employee raises a ticket
    const created = await createTicket(d.employee.accessToken, { priority: 'HIGH', category: 'NETWORK', subject: 'VPN keeps dropping' });
    expect(created).toMatchObject({ number: 1, ticketNumber: 'TKT-000001', status: 'OPEN', priority: 'HIGH', category: 'NETWORK' });
    const t = await api().get(`${T}/${created.id}`).set(as(d.employee));
    expect(t.body.data.requester.membershipId).toBe(d.employee.membershipId);
    expect(t.body.data.assignee).toBeNull();
    // HIGH default SLA: 60 min first response, 480 min resolution
    const createdAt = new Date(t.body.data.createdAt).getTime();
    expect(new Date(t.body.data.sla.firstResponseDueAt).getTime() - createdAt).toBe(60 * 60_000);
    expect(new Date(t.body.data.sla.resolutionDueAt).getTime() - createdAt).toBe(480 * 60_000);
    expect(t.body.data.sla).toMatchObject({ firstResponseBreached: false, resolutionBreached: false, paused: false });

    // 2. Admin routes it to the Network team
    const routed = await api().post(`${T}/${created.id}/assign`).set(as(d.admin)).send({ teamId: d.networkTeamId });
    expect(routed.status).toBe(200);
    expect(routed.body.data.team.id).toBe(d.networkTeamId);

    // 3. Agent A (Network) accepts it
    const accepted = await api().post(`${T}/${created.id}/accept`).set(as(d.agentA));
    expect(accepted.status).toBe(200);
    expect(accepted.body.data).toMatchObject({ status: 'IN_PROGRESS', assignee: { membershipId: d.agentA.membershipId } });

    // 4. Public comment (first response) + internal note
    const reply = await api().post(`${T}/${created.id}/comments`).set(as(d.agentA)).send({ body: 'Which VPN client version are you on?' });
    expect(reply.status).toBe(201);
    const note = await api().post(`${T}/${created.id}/comments`).set(as(d.agentA)).send({ body: 'Probably the MTU issue from last week', isInternal: true });
    expect(note.status).toBe(201);
    const afterReply = await api().get(`${T}/${created.id}`).set(as(d.agentA));
    expect(afterReply.body.data.sla.firstResponseAt).not.toBeNull();

    // 5. Waiting on the requester pauses the SLA
    const pending = await api().patch(`${T}/${created.id}/status`).set(as(d.agentA)).send({ status: 'PENDING' });
    expect(pending.body.data).toMatchObject({ status: 'PENDING', sla: { paused: true } });

    // 6. Employee replies -> back to IN_PROGRESS, SLA resumes
    const employeeReply = await api().post(`${T}/${created.id}/comments`).set(as(d.employee)).send({ body: 'Version 5.2.1' });
    expect(employeeReply.status).toBe(201);
    const resumed = await api().get(`${T}/${created.id}`).set(as(d.employee));
    expect(resumed.body.data).toMatchObject({ status: 'IN_PROGRESS', sla: { paused: false } });

    // Employee sees the public thread but not the internal note
    const employeeView = await api().get(`${T}/${created.id}/comments`).set(as(d.employee));
    expect(employeeView.body.data.map((c: { body: string }) => c.body)).toEqual(['Which VPN client version are you on?', 'Version 5.2.1']);
    const agentView = await api().get(`${T}/${created.id}/comments`).set(as(d.agentA));
    expect(agentView.body.data).toHaveLength(3);

    // 7. Resolution details are required
    expect((await api().post(`${T}/${created.id}/resolve`).set(as(d.agentA)).send({ resolution: 'done' })).status).toBe(400);
    const resolved = await api()
      .post(`${T}/${created.id}/resolve`)
      .set(as(d.agentA))
      .send({ resolution: 'Lowered MTU to 1400 on the VPN profile and pushed the update.' });
    expect(resolved.status).toBe(200);
    expect(resolved.body.data).toMatchObject({ status: 'RESOLVED', resolvedBy: { membershipId: d.agentA.membershipId } });
    expect(resolved.body.data.resolution).toContain('MTU');

    // 8. Requester cannot keep chatting on a resolved ticket – must reopen
    expect((await api().post(`${T}/${created.id}/comments`).set(as(d.employee)).send({ body: 'still broken' })).status).toBe(400);
    const reopened = await api().post(`${T}/${created.id}/reopen`).set(as(d.employee)).send({ reason: 'It dropped again after lunch' });
    expect(reopened.status).toBe(200);
    expect(reopened.body.data).toMatchObject({ status: 'REOPENED', reopenCount: 1, resolution: null, resolvedAt: null });

    // 9. Resolve again and the requester confirms by closing
    await api().patch(`${T}/${created.id}/status`).set(as(d.agentA)).send({ status: 'IN_PROGRESS' });
    await api().post(`${T}/${created.id}/resolve`).set(as(d.agentA)).send({ resolution: 'Replaced the faulty docking station network adapter.' });
    const closed = await api().patch(`${T}/${created.id}/status`).set(as(d.employee)).send({ status: 'CLOSED' });
    expect(closed.status).toBe(200);
    expect(closed.body.data.status).toBe('CLOSED');
    expect(closed.body.data.closedAt).not.toBeNull();

    // 10. CLOSED is final for the requester
    expect((await api().post(`${T}/${created.id}/reopen`).set(as(d.employee)).send({ reason: 'again!!' })).status).toBe(400);
    expect((await api().post(`${T}/${created.id}/comments`).set(as(d.employee)).send({ body: 'hello?' })).status).toBe(400);
    expect((await api().patch(`${T}/${created.id}`).set(as(d.agentA)).send({ priority: 'LOW' })).status).toBe(400);

    // 11. Full history is recorded, internal entries hidden from the requester
    const staffHistory = await api().get(`${T}/${created.id}/activities`).set(as(d.admin));
    const types = staffHistory.body.data.map((a: { type: string }) => a.type);
    expect(types).toEqual([
      'CREATED',
      'TEAM_CHANGED',
      'ACCEPTED',
      'STATUS_CHANGED',
      'COMMENT_ADDED',
      'INTERNAL_NOTE_ADDED',
      'STATUS_CHANGED', // -> PENDING
      'COMMENT_ADDED',
      'STATUS_CHANGED', // -> IN_PROGRESS (requester replied)
      'RESOLVED',
      'REOPENED',
      'STATUS_CHANGED',
      'RESOLVED',
      'CLOSED',
    ]);
    const requesterHistory = await api().get(`${T}/${created.id}/activities`).set(as(d.employee));
    expect(requesterHistory.body.data.map((a: { type: string }) => a.type)).not.toContain('INTERNAL_NOTE_ADDED');

    // 12. Admin-level lifecycle events are in the organization audit log
    const auditRes = await api().get(`${V1}/organizations/current/audit-logs`).set(as(d.admin));
    const actions = auditRes.body.data.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['ticket.assigned', 'ticket.resolved', 'ticket.reopened', 'ticket.closed']));

    // 13. Admins may still reopen a closed ticket
    const adminReopen = await api().post(`${T}/${created.id}/reopen`).set(as(d.admin)).send({ reason: 'Escalated by management' });
    expect(adminReopen.body.data.status).toBe('REOPENED');
  });

  it('ticket numbers are sequential per organization', async () => {
    const d = await setupDesk();
    const a = await createTicket(d.employee.accessToken);
    const b = await createTicket(d.employee2.accessToken);
    const other = await createTicket(d.otherOrgEmployee.accessToken);
    expect([a.number, b.number, other.number]).toEqual([1, 2, 1]);
  });

  it('concurrent ticket creation never duplicates numbers', async () => {
    const d = await setupDesk();
    const results = await Promise.all(Array.from({ length: 8 }, () => createTicket(d.employee.accessToken)));
    expect(new Set(results.map((r) => r.number)).size).toBe(8);
    expect(Math.max(...results.map((r) => r.number))).toBe(8);
  });
});

describe('reopen rules', () => {
  async function resolvedTicket() {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    await api().post(`${T}/${t.id}/assign`).set(as(d.admin)).send({ assigneeMembershipId: d.agentB.membershipId });
    await api().post(`${T}/${t.id}/resolve`).set(as(d.agentB)).send({ resolution: 'Reseated the RAM modules.' });
    return { d, t };
  }

  it('the requester can only reopen within the reopen window', async () => {
    const { d, t } = await resolvedTicket();
    await prisma.ticket.update({ where: { id: t.id }, data: { resolvedAt: new Date(Date.now() - 8 * 86_400_000) } });
    const res = await api().post(`${T}/${t.id}/reopen`).set(as(d.employee)).send({ reason: 'Not fixed' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/within 7 days/);
  });

  it('the requester can reopen at most 3 times', async () => {
    const { d, t } = await resolvedTicket();
    await prisma.ticket.update({ where: { id: t.id }, data: { reopenCount: 3 } });
    expect((await api().post(`${T}/${t.id}/reopen`).set(as(d.employee)).send({ reason: 'Not fixed' })).status).toBe(400);
    // staff are not limited
    expect((await api().post(`${T}/${t.id}/reopen`).set(as(d.agentB)).send({ reason: 'Found regression' })).status).toBe(200);
  });

  it('other employees and unrelated agents cannot reopen', async () => {
    const { d, t } = await resolvedTicket();
    expect((await api().post(`${T}/${t.id}/reopen`).set(as(d.employee2)).send({ reason: 'Not mine' })).status).toBe(404);
    expect((await api().post(`${T}/${t.id}/reopen`).set(as(d.agentA)).send({ reason: 'Not mine' })).status).toBe(404);
  });

  it('only resolved tickets can be reopened', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    expect((await api().post(`${T}/${t.id}/reopen`).set(as(d.employee)).send({ reason: 'whatever' })).status).toBe(400);
  });

  it('resolved tickets are auto-closed after the window, by the system', async () => {
    const { d, t } = await resolvedTicket();
    await prisma.ticket.update({ where: { id: t.id }, data: { resolvedAt: new Date(Date.now() - 8 * 86_400_000) } });
    expect(await autoCloseResolvedTickets()).toBe(1);
    const after = await api().get(`${T}/${t.id}`).set(as(d.employee));
    expect(after.body.data.status).toBe('CLOSED');
    const history = await api().get(`${T}/${t.id}/activities`).set(as(d.admin));
    const last = history.body.data.at(-1);
    expect(last).toMatchObject({ type: 'CLOSED', actor: null, metadata: { reason: 'auto_closed' } });
  });
});

describe('status rules', () => {
  it('enforces the transition table and resolution endpoint', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    // cannot start work without an assignee
    expect((await api().patch(`${T}/${t.id}/status`).set(as(d.admin)).send({ status: 'IN_PROGRESS' })).status).toBe(400);
    // RESOLVED/REOPENED are not settable directly
    expect((await api().patch(`${T}/${t.id}/status`).set(as(d.admin)).send({ status: 'RESOLVED' })).status).toBe(400);
    expect((await api().patch(`${T}/${t.id}/status`).set(as(d.admin)).send({ status: 'REOPENED' })).status).toBe(400);
    // requester cannot close an unresolved ticket; admin can (cancel)
    expect((await api().patch(`${T}/${t.id}/status`).set(as(d.employee)).send({ status: 'CLOSED' })).status).toBe(400);
    const cancelled = await api().patch(`${T}/${t.id}/status`).set(as(d.admin)).send({ status: 'CLOSED', note: 'Duplicate of TKT-000002' });
    expect(cancelled.body.data.status).toBe('CLOSED');
  });

  it('unassigning an in-progress ticket returns it to the queue', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    await api().post(`${T}/${t.id}/accept`).set(as(d.agentB));
    const res = await api().post(`${T}/${t.id}/assign`).set(as(d.admin)).send({ assigneeMembershipId: null });
    expect(res.body.data).toMatchObject({ status: 'OPEN', assignee: null });
  });

  it('deactivating or demoting an agent returns their open tickets to the queue', async () => {
    const d = await setupDesk();
    const t1 = await createTicket(d.employee.accessToken);
    const t2 = await createTicket(d.employee.accessToken);
    await api().post(`${T}/${t1.id}/accept`).set(as(d.agentB));
    await api().post(`${T}/${t2.id}/accept`).set(as(d.agentA));

    await api().patch(`${V1}/organizations/current/members/${d.agentB.membershipId}/status`).set(as(d.admin)).send({ status: 'DEACTIVATED' });
    await api().patch(`${V1}/organizations/current/members/${d.agentA.membershipId}/role`).set(as(d.admin)).send({ role: 'EMPLOYEE' });

    for (const id of [t1.id, t2.id]) {
      const r = await api().get(`${T}/${id}`).set(as(d.admin));
      expect(r.body.data).toMatchObject({ status: 'OPEN', assignee: null });
    }
  });

  it('deleting a team detaches its tickets', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken);
    await api().post(`${T}/${t.id}/assign`).set(as(d.admin)).send({ teamId: d.networkTeamId });
    expect((await api().delete(`${V1}/teams/${d.networkTeamId}`).set(as(d.admin))).status).toBe(200);
    const r = await api().get(`${T}/${t.id}`).set(as(d.admin));
    expect(r.body.data.team).toBeNull();
  });
});

describe('editing, priority and SLA', () => {
  it('requester edits only before pickup; staff change priority (SLA recomputed); admin overrides due date', async () => {
    const d = await setupDesk();
    const t = await createTicket(d.employee.accessToken, { priority: 'LOW' });
    expect((await api().patch(`${T}/${t.id}`).set(as(d.employee)).send({ subject: 'Laptop dead after update' })).status).toBe(200);
    expect((await api().patch(`${T}/${t.id}`).set(as(d.employee)).send({ priority: 'CRITICAL' })).status).toBe(403);

    await api().post(`${T}/${t.id}/accept`).set(as(d.agentB));
    expect((await api().patch(`${T}/${t.id}`).set(as(d.employee)).send({ subject: 'Changed my mind' })).status).toBe(403);

    const raised = await api().patch(`${T}/${t.id}`).set(as(d.agentB)).send({ priority: 'CRITICAL' });
    expect(raised.status).toBe(200);
    const created = new Date(raised.body.data.createdAt).getTime();
    expect(new Date(raised.body.data.sla.resolutionDueAt).getTime() - created).toBe(240 * 60_000);

    expect((await api().patch(`${T}/${t.id}`).set(as(d.agentB)).send({ dueAt: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(403);
    const due = new Date(Date.now() + 2 * 86_400_000);
    const overridden = await api().patch(`${T}/${t.id}`).set(as(d.admin)).send({ dueAt: due.toISOString() });
    expect(new Date(overridden.body.data.dueAt).getTime()).toBe(due.getTime());
    // priority change keeps the manual due date
    const again = await api().patch(`${T}/${t.id}`).set(as(d.admin)).send({ priority: 'HIGH' });
    expect(new Date(again.body.data.dueAt).getTime()).toBe(due.getTime());
    expect((await api().patch(`${T}/${t.id}`).set(as(d.admin)).send({ dueAt: '2001-01-01T00:00:00Z' })).status).toBe(400);
  });

  it('uses the organization SLA settings', async () => {
    const d = await setupDesk();
    await api().patch(`${V1}/organizations/current/settings`).set(as(d.admin)).send({ sla: { medium: { firstResponseMinutes: 30, resolutionMinutes: 120 } } });
    const t = await createTicket(d.employee.accessToken, { priority: 'MEDIUM' });
    const r = await api().get(`${T}/${t.id}`).set(as(d.employee));
    const created = new Date(r.body.data.createdAt).getTime();
    expect(new Date(r.body.data.sla.firstResponseDueAt).getTime() - created).toBe(30 * 60_000);
    expect(new Date(r.body.data.dueAt).getTime() - created).toBe(120 * 60_000);
  });
});
