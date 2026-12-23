import '../helpers/setup-integration.js';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as connectClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { dispatchPendingNotifications, notificationDispatchQueue } from '../../src/modules/notifications/notification-dispatcher.js';
import { notificationEmailQueue, notify, sweepPendingEmails } from '../../src/modules/notifications/notifications.service.js';
import { runReminders, runSlaMonitor } from '../../src/modules/notifications/sla-monitor.js';
import { closeRealtime, initRealtime } from '../../src/realtime/socket.js';
import { testMailControl, testOutbox } from '../../src/services/mail/mail.service.js';
import { V1, api, app, type TestAccount } from '../helpers/api.js';
import { T, as, createTicket, setupDesk, type Desk } from '../helpers/tickets.js';

const N = `${V1}/notifications`;

async function flush() {
  await notificationDispatchQueue().onIdle();
  await dispatchPendingNotifications();
  await notificationEmailQueue().onIdle();
}

async function notificationsOf(acc: TestAccount) {
  return prisma.notification.findMany({ where: { recipientMembershipId: acc.membershipId }, orderBy: { createdAt: 'asc' } });
}
const typesOf = async (acc: TestAccount) => (await notificationsOf(acc)).map((n) => n.type);

let desk: Desk;
beforeEach(async () => {
  desk = await setupDesk();
  await flush();
  testOutbox.length = 0;
});

describe('ticket event notifications', () => {
  it('ticket created: requester confirmation + staff alert, emails captured (never sent)', async () => {
    const t = await createTicket(desk.employee.accessToken);
    await flush();
    expect(await typesOf(desk.employee)).toEqual(['TICKET_CREATED']);
    expect(await typesOf(desk.admin)).toEqual(['TICKET_CREATED']);
    expect(await typesOf(desk.agentA)).toEqual([]); // no team -> admins only
    const n = (await notificationsOf(desk.admin))[0]!;
    expect(n.ticketId).toBe(t.id);
    expect(n.emailStatus).toBe('SENT');
    expect(testOutbox.some((m) => m.to === desk.admin.email && m.subject.includes(t.ticketNumber))).toBe(true);
    // Other organization learns nothing
    expect(await prisma.notification.count({ where: { organizationId: desk.otherOrgAdmin.organizationId } })).toBe(0);
  });

  it('assignment, status, comments, resolve and reopen notify the right people', async () => {
    const t = await createTicket(desk.employee.accessToken);
    await api().post(`${T}/${t.id}/assign`).set(as(desk.admin)).send({ assigneeMembershipId: desk.agentA.membershipId }).expect(200);
    await flush();
    expect(await typesOf(desk.agentA)).toEqual(['TICKET_ASSIGNED']);
    expect(await typesOf(desk.employee)).toEqual(['TICKET_CREATED', 'TICKET_ASSIGNED']);

    await api().patch(`${T}/${t.id}/status`).set(as(desk.agentA)).send({ status: 'IN_PROGRESS' }).expect(200);
    await api().post(`${T}/${t.id}/comments`).set(as(desk.agentA)).send({ body: 'Please try a hard reset.' }).expect(201);
    await api().post(`${T}/${t.id}/comments`).set(as(desk.agentA)).send({ body: 'Secret: probably the disk.', isInternal: true }).expect(201);
    await flush();
    const employee = await notificationsOf(desk.employee);
    expect(employee.map((n) => n.type)).toEqual(['TICKET_CREATED', 'TICKET_ASSIGNED', 'TICKET_STATUS_CHANGED', 'TICKET_COMMENTED']);
    // Internal notes never reach the requester (in-app or email)
    expect(JSON.stringify(employee)).not.toContain('Internal note');
    expect(testOutbox.filter((m) => m.to === desk.employee.email).some((m) => /internal|Secret/i.test(m.text))).toBe(false);
    expect(await typesOf(desk.agentA)).toEqual(['TICKET_ASSIGNED']); // own actions do not notify

    await api().post(`${T}/${t.id}/comments`).set(as(desk.employee)).send({ body: 'Still black screen.' }).expect(201);
    await api().post(`${T}/${t.id}/resolve`).set(as(desk.agentA)).send({ resolution: 'Replaced the faulty SSD.' }).expect(200);
    await api().post(`${T}/${t.id}/reopen`).set(as(desk.employee)).send({ reason: 'It broke again today' }).expect(200);
    await flush();
    expect(await typesOf(desk.agentA)).toEqual(['TICKET_ASSIGNED', 'TICKET_COMMENTED', 'TICKET_REOPENED']);
    expect((await typesOf(desk.employee)).at(-1)).toBe('TICKET_RESOLVED'); // reopen was their own action
  });

  it('never duplicates: re-dispatch and repeated drafts are no-ops', async () => {
    await createTicket(desk.employee.accessToken);
    await flush();
    await prisma.ticketActivity.updateMany({ data: { notificationProcessedAt: null } }); // simulate a crashed/replayed batch
    await flush();
    expect(await typesOf(desk.admin)).toEqual(['TICKET_CREATED']);
    const draft = { organizationId: desk.admin.organizationId, recipientMembershipId: desk.admin.membershipId, type: 'REMINDER' as const, title: 'x', body: 'y', dedupeKey: 'test:1' };
    expect(await notify([draft])).toHaveLength(1);
    expect(await notify([draft, draft])).toHaveLength(0);
    await flush();
    expect(testOutbox.filter((m) => m.to === desk.admin.email && m.subject.includes('] x'))).toHaveLength(1);
  });
});

describe('email delivery retries', () => {
  it('retries transient SMTP failures, then succeeds exactly once', async () => {
    testMailControl.failNext = 2;
    await createTicket(desk.employee.accessToken);
    await flush();
    const mine = await notificationsOf(desk.admin);
    expect(mine[0]!.emailStatus).toBe('SENT');
    const toAdminOrEmployee = testOutbox.filter((m) => m.to === desk.admin.email || m.to === desk.employee.email);
    expect(toAdminOrEmployee).toHaveLength(2);
    const all = await prisma.notification.findMany();
    expect(all.reduce((s, n) => s + n.emailAttempts, 0)).toBe(4); // 2 failures + 2 successes
  });

  it('gives up after the max attempts and records FAILED without leaking addresses', async () => {
    testMailControl.failNext = 100;
    await createTicket(desk.employee.accessToken);
    await flush();
    const n = (await notificationsOf(desk.admin))[0]!;
    expect(n.emailStatus).toBe('FAILED');
    expect(n.emailAttempts).toBe(5);
    expect(n.emailError).toContain('simulated');
    expect(testOutbox).toHaveLength(0);
    testMailControl.failNext = 0;
    expect(await sweepPendingEmails(0)).toBe(0); // FAILED is final
  });
});

describe('in-app notification API', () => {
  it('lists, counts and marks only the caller’s own notifications', async () => {
    await createTicket(desk.employee.accessToken);
    await createTicket(desk.otherOrgEmployee.accessToken);
    await flush();

    const list = await api().get(N).set(as(desk.admin)).expect(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.meta.unread).toBe(1);
    const id = list.body.data[0].id as string;

    // Another organization's admin and a colleague cannot touch it
    await api().post(`${N}/${id}/read`).set(as(desk.otherOrgAdmin)).expect(404);
    await api().post(`${N}/${id}/read`).set(as(desk.agentA)).expect(404);
    const other = await api().get(N).set(as(desk.otherOrgAdmin)).expect(200);
    expect(other.body.data.map((n: { id: string }) => n.id)).not.toContain(id);

    await api().post(`${N}/${id}/read`).set(as(desk.admin)).expect(200);
    expect((await api().get(`${N}/unread-count`).set(as(desk.admin))).body.data.unread).toBe(0);
    expect((await api().get(`${N}?unread=true`).set(as(desk.admin))).body.data).toHaveLength(0);

    const emp = await api().post(`${N}/read-all`).set(as(desk.employee)).expect(200);
    expect(emp.body.data.updated).toBe(1);
    await api().get(N).expect(401);
  });

  it('preferences: muting and email opt-out are honoured and audited; breaches cannot be muted', async () => {
    await api().patch(`${N}/preferences`).set(as(desk.admin)).send({ mutedTypes: ['TICKET_CREATED'] }).expect(200);
    await api().patch(`${N}/preferences`).set(as(desk.employee)).send({ emailEnabled: false }).expect(200);
    await api().patch(`${N}/preferences`).set(as(desk.admin)).send({ mutedTypes: ['SLA_BREACHED'] }).expect(400);
    await api().patch(`${N}/preferences`).set(as(desk.admin)).send({ organizationId: desk.otherOrgAdmin.organizationId }).expect(400);

    await createTicket(desk.employee.accessToken);
    await flush();
    expect(await typesOf(desk.admin)).toEqual([]);
    const emp = await notificationsOf(desk.employee);
    expect(emp[0]!.emailStatus).toBe('NOT_REQUIRED');
    expect(testOutbox.filter((m) => m.to === desk.employee.email)).toHaveLength(0);
    expect(await prisma.auditLog.count({ where: { action: 'notification.preferences_updated', organizationId: desk.admin.organizationId } })).toBe(2);
    expect((await api().get(`${N}/preferences`).set(as(desk.employee))).body.data).toEqual({ emailEnabled: false, mutedTypes: [] });
  });
});

describe('SLA monitoring and escalation', () => {
  const minutes = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

  it('warns, breaches and escalates once per event; never changes status/priority/assignee', async () => {
    const t = await createTicket(desk.employee.accessToken);
    await api().post(`${T}/${t.id}/assign`).set(as(desk.admin)).send({ teamId: desk.networkTeamId, assigneeMembershipId: desk.agentA.membershipId }).expect(200);
    await flush();
    const before = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });

    // 80% of the first-response target -> warning to the assignee
    const warnAt = minutes(before.createdAt, ((before.firstResponseDueAt.getTime() - before.createdAt.getTime()) / 60_000) * 0.8);
    expect((await runSlaMonitor(warnAt)).events).toBe(1);
    expect(await typesOf(desk.agentA)).toContain('SLA_APPROACHING');

    // Past the resolution due date -> breaches + escalation level 1 (assignee + team)
    const breachAt = minutes(before.dueAt, 1);
    const r1 = await runSlaMonitor(breachAt);
    expect(r1.events).toBe(3); // FIRST_RESPONSE_BREACHED, RESOLUTION_BREACHED, ESCALATED(1)
    expect((await runSlaMonitor(breachAt)).events).toBe(0); // idempotent
    await flush();
    expect(await typesOf(desk.agentC)).toEqual(['TICKET_ESCALATED']); // team member
    expect((await typesOf(desk.admin)).filter((x) => x === 'SLA_BREACHED')).toHaveLength(2);

    // +60 min -> level 2 goes to admins
    await runSlaMonitor(minutes(before.dueAt, 61));
    expect((await typesOf(desk.admin)).filter((x) => x === 'TICKET_ESCALATED')).toHaveLength(1);

    const after = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(after.escalationLevel).toBe(2);
    expect([after.status, after.priority, after.assigneeMembershipId]).toEqual([before.status, before.priority, before.assigneeMembershipId]);
    expect(await prisma.slaEvent.count({ where: { ticketId: t.id } })).toBe(5);
    expect(await prisma.auditLog.count({ where: { action: { in: ['sla.breached', 'sla.escalated'] }, targetId: t.id } })).toBe(4);

    // Escalation activity is staff-only; the requester never sees it
    const acts = await api().get(`${T}/${t.id}/activities`).set(as(desk.employee)).expect(200);
    expect(JSON.stringify(acts.body.data)).not.toMatch(/ESCALATED|SLA_BREACHED/);
    const staffActs = await api().get(`${T}/${t.id}/activities`).set(as(desk.agentA)).expect(200);
    expect(JSON.stringify(staffActs.body.data)).toMatch(/ESCALATED/);

    // DTO shows the countdown/breach state
    const dto = await api().get(`${T}/${t.id}`).set(as(desk.agentA)).expect(200);
    expect(dto.body.data.sla).toMatchObject({ escalationLevel: 2 });

    // No other organization received anything
    expect(await prisma.notification.count({ where: { organizationId: desk.otherOrgAdmin.organizationId } })).toBe(0);
  });

  it('paused (PENDING) and resolved tickets are not monitored', async () => {
    const a = await createTicket(desk.employee.accessToken);
    const b = await createTicket(desk.employee.accessToken);
    await api().post(`${T}/${a.id}/assign`).set(as(desk.admin)).send({ assigneeMembershipId: desk.agentA.membershipId }).expect(200);
    await api().patch(`${T}/${a.id}/status`).set(as(desk.agentA)).send({ status: 'PENDING' }).expect(200);
    await api().post(`${T}/${b.id}/assign`).set(as(desk.admin)).send({ assigneeMembershipId: desk.agentA.membershipId }).expect(200);
    await api().post(`${T}/${b.id}/resolve`).set(as(desk.agentA)).send({ resolution: 'Fixed the boot loader.' }).expect(200);
    expect((await runSlaMonitor(new Date(Date.now() + 30 * 86_400_000))).events).toBe(0);
  });

  it('business-hours SLA settings change the computed due dates', async () => {
    await api()
      .patch(`${V1}/organizations/current/settings`)
      .set(as(desk.admin))
      .send({ sla: { businessHoursOnly: true, businessHours: { timezone: 'Asia/Kolkata', workDays: [1, 2, 3, 4, 5], start: '09:00', end: '18:00', holidays: [] } } })
      .expect(200);
    await api().patch(`${V1}/organizations/current/settings`).set(as(desk.agentA)).send({ sla: { businessHoursOnly: false } }).expect(403);
    const t = await createTicket(desk.employee.accessToken);
    const row = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    const { businessMsBetween } = await import('../../src/modules/tickets/business-hours.js');
    const cal = { timezone: 'Asia/Kolkata', workDays: [1, 2, 3, 4, 5], start: '09:00', end: '18:00', holidays: [] };
    expect(Math.round(businessMsBetween(row.createdAt, row.firstResponseDueAt, cal) / 60_000)).toBe(240); // MEDIUM: 240 working minutes
  });

  it('reminders: waiting-for-reply and unassigned tickets, sent once', async () => {
    const a = await createTicket(desk.employee.accessToken);
    const b = await createTicket(desk.employee2.accessToken);
    await api().post(`${T}/${a.id}/assign`).set(as(desk.admin)).send({ assigneeMembershipId: desk.agentA.membershipId }).expect(200);
    await api().patch(`${T}/${a.id}/status`).set(as(desk.agentA)).send({ status: 'PENDING' }).expect(200);
    await flush();
    const later = new Date(Date.now() + 25 * 3_600_000);
    const first = await runReminders(later);
    expect(await runReminders(later)).toBe(0);
    expect(first).toBe(2); // requester of A + the admin for unassigned B
    expect((await typesOf(desk.employee)).filter((x) => x === 'REMINDER')).toHaveLength(1);
    expect((await notificationsOf(desk.admin)).some((n) => n.type === 'REMINDER' && n.ticketId === b.id)).toBe(true);
  });
});

describe('assignment suggestions', () => {
  it('ranks eligible staff by workload; employees are refused', async () => {
    const t1 = await createTicket(desk.employee.accessToken);
    const t2 = await createTicket(desk.employee.accessToken);
    await api().post(`${T}/${t1.id}/assign`).set(as(desk.admin)).send({ assigneeMembershipId: desk.agentA.membershipId }).expect(200);
    await api().post(`${T}/${t2.id}/assign`).set(as(desk.admin)).send({ teamId: desk.networkTeamId }).expect(200);
    const res = await api().get(`${T}/${t2.id}/assignment-suggestions`).set(as(desk.admin)).expect(200);
    const ids = res.body.data.suggestions.map((s: { membershipId: string }) => s.membershipId);
    expect(ids).toEqual([desk.agentC.membershipId, desk.agentA.membershipId]); // team only, least loaded first
    expect(res.body.data.suggestions[1].activeTickets).toBe(1);
    await api().get(`${T}/${t2.id}/assignment-suggestions`).set(as(desk.employee)).expect(403);
    await api().get(`${T}/${t2.id}/assignment-suggestions`).set(as(desk.otherOrgAdmin)).expect(404);
    // Suggestions never assign anything
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: t2.id } })).assigneeMembershipId).toBeNull();
  });
});

describe('real-time (Socket.IO)', () => {
  let server: HttpServer;
  let url: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    server = createServer(app);
    initRealtime(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    sockets.forEach((s) => s.close());
    await closeRealtime();
    await new Promise((r) => server.close(r));
  });

  const connect = (token: string) =>
    new Promise<Socket>((resolve, reject) => {
      const s = connectClient(url, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
      sockets.push(s);
      s.on('connect', () => resolve(s));
      s.on('connect_error', (e) => reject(e));
    });
  const next = <X>(s: Socket, event: string, ms = 3000) =>
    new Promise<X>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${event}`)), ms);
      s.once(event, (p: X) => {
        clearTimeout(timer);
        resolve(p);
      });
    });
  const collect = (s: Socket, event: string) => {
    const got: unknown[] = [];
    s.on(event, (p) => got.push(p));
    return got;
  };

  it('rejects connections without a valid token', async () => {
    await expect(connect('not-a-token')).rejects.toThrow(/unauthorized/);
    await expect(connect('')).rejects.toThrow(/unauthorized/);
  });

  it('pushes notifications only to their recipient', async () => {
    const agent = await connect(desk.agentA.accessToken);
    const other = await connect(desk.otherOrgAdmin.accessToken);
    const otherGot = collect(other, 'notification');
    const t = await createTicket(desk.employee.accessToken);
    const incoming = next<{ type: string; ticketId: string }>(agent, 'notification');
    await api().post(`${T}/${t.id}/assign`).set(as(desk.admin)).send({ assigneeMembershipId: desk.agentA.membershipId }).expect(200);
    await flush();
    expect(await incoming).toMatchObject({ type: 'TICKET_ASSIGNED', ticketId: t.id });
    expect(otherGot).toHaveLength(0);
  });

  it('ticket rooms enforce visibility; internal activity reaches staff only', async () => {
    const t = await createTicket(desk.employee.accessToken);
    await api().post(`${T}/${t.id}/assign`).set(as(desk.admin)).send({ assigneeMembershipId: desk.agentA.membershipId }).expect(200);
    await flush();
    const requester = await connect(desk.employee.accessToken);
    const staff = await connect(desk.agentA.accessToken);
    const outsider = await connect(desk.otherOrgAdmin.accessToken);
    const colleague = await connect(desk.employee2.accessToken);
    const sub = (s: Socket) => s.timeout(3000).emitWithAck('ticket:subscribe', t.id) as Promise<{ ok: boolean }>;
    expect(await sub(requester)).toEqual({ ok: true });
    expect(await sub(staff)).toEqual({ ok: true });
    expect(await sub(outsider)).toEqual({ ok: false });
    expect(await sub(colleague)).toEqual({ ok: false });
    expect(await (requester.timeout(3000).emitWithAck('ticket:subscribe', 'x') as Promise<{ ok: boolean }>)).toEqual({ ok: false });

    const requesterGot = collect(requester, 'ticket:activity');
    const outsiderGot = collect(outsider, 'ticket:activity');
    const staffNote = next<{ type: string }>(staff, 'ticket:activity');
    await api().post(`${T}/${t.id}/comments`).set(as(desk.agentA)).send({ body: 'internal only', isInternal: true }).expect(201);
    await flush();
    expect((await staffNote).type).toBe('INTERNAL_NOTE_ADDED');
    const publicEvent = next<{ type: string }>(requester, 'ticket:activity');
    await api().post(`${T}/${t.id}/comments`).set(as(desk.agentA)).send({ body: 'public reply' }).expect(201);
    await flush();
    expect((await publicEvent).type).toBe('COMMENT_ADDED');
    expect(requesterGot.map((p) => (p as { type: string }).type)).not.toContain('INTERNAL_NOTE_ADDED');
    expect(outsiderGot).toHaveLength(0);
  });

  it('disconnects a member when they are deactivated', async () => {
    const s = await connect(desk.agentB.accessToken);
    const gone = next<string>(s, 'disconnect');
    await api().patch(`${V1}/organizations/current/members/${desk.agentB.membershipId}/status`).set(as(desk.admin)).send({ status: 'DEACTIVATED' }).expect(200);
    expect(await gone).toBeTruthy();
    await expect(connect(desk.agentB.accessToken)).rejects.toThrow(/unauthorized/);
  });
});
