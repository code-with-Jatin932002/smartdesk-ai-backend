import '../helpers/setup-integration.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { runSlaMonitor } from '../../src/modules/notifications/sla-monitor.js';
import { V1, api, bearer, createSuperAdmin } from '../helpers/api.js';
import { T, as, createTicket, setupDesk, type Desk } from '../helpers/tickets.js';

const A = `${V1}/analytics`;
const P = `${V1}/platform`;

let desk: Desk;
let ids: string[];

/** Org A: 4 tickets (1 resolved by agentA, 1 critical open assigned to agentA, 2 open). Org B: 1 ticket. */
beforeEach(async () => {
  desk = await setupDesk();
  const t1 = await createTicket(desk.employee.accessToken, { category: 'NETWORK' });
  const t2 = await createTicket(desk.employee.accessToken, { category: 'NETWORK' });
  const t3 = await createTicket(desk.employee2.accessToken, { category: 'SOFTWARE' });
  const t4 = await createTicket(desk.employee2.accessToken, { subject: '=HYPERLINK("http://evil.example","x")' });
  await createTicket(desk.otherOrgEmployee.accessToken, { category: 'SOFTWARE' });
  ids = [t1.id, t2.id, t3.id, t4.id];
  await prisma.ticket.update({ where: { id: t2.id }, data: { priority: 'CRITICAL' } });
  for (const t of [t1, t2]) await api().post(`${T}/${t.id}/assign`).set(as(desk.admin)).send({ assigneeMembershipId: desk.agentA.membershipId }).expect(200);
  await api().post(`${T}/${t1.id}/comments`).set(as(desk.agentA)).send({ body: 'Looking into it.' }).expect(201);
  await api().post(`${T}/${t1.id}/resolve`).set(as(desk.agentA)).send({ resolution: 'Reset the access point.' }).expect(200);
});

describe('IT Admin analytics', () => {
  it('overview counts only the caller’s organization', async () => {
    const res = await api().get(`${A}/overview`).set(as(desk.admin)).expect(200);
    const d = res.body.data;
    expect(d.tickets).toMatchObject({ total: 4, openTotal: 3, resolved: 1, criticalOpen: 1, createdInRange: 4, resolvedInRange: 1, unassigned: 2 });
    expect(d.sla.resolutionCompliancePercent).toBe(100);
    expect(d.sla.firstResponseCompliancePercent).toBe(100);
    expect(typeof d.sla.avgResolutionMinutes).toBe('number');

    const other = await api().get(`${A}/overview`).set(as(desk.otherOrgAdmin)).expect(200);
    expect(other.body.data.tickets).toMatchObject({ total: 1, resolved: 0 });
  });

  it('never accepts an organization from the client', async () => {
    await api().get(`${A}/overview?organizationId=${desk.otherOrgAdmin.organizationId}`).set(as(desk.admin)).expect(400);
    await api().get(`${A}/overview`).set({ ...as(desk.admin), 'X-Organization-Id': desk.otherOrgAdmin.organizationId }).expect(200)
      .then((r) => expect(r.body.data.tickets.total).toBe(4));
  });

  it('role isolation: agents and employees cannot read org analytics', async () => {
    for (const path of ['overview', 'trends', 'distribution', 'agents', 'sla', 'ai-usage', 'reports/tickets']) {
      await api().get(`${A}/${path}`).set(as(desk.agentA)).expect(403);
      await api().get(`${A}/${path}`).set(as(desk.employee)).expect(403);
    }
    await api().get(`${A}/me`).set(as(desk.employee)).expect(403);
    await api().get(`${A}/overview`).expect(401);
  });

  it('trends: bucketed series that adds up', async () => {
    const res = await api().get(`${A}/trends?interval=day`).set(as(desk.admin)).expect(200);
    const pts = res.body.data.points as { bucket: string; created: number; resolved: number }[];
    expect(pts.length).toBeGreaterThanOrEqual(30);
    expect(pts.reduce((s, p) => s + p.created, 0)).toBe(4);
    expect(pts.reduce((s, p) => s + p.resolved, 0)).toBe(1);
    expect(pts[0]!.bucket).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const monthly = await api().get(`${A}/trends?interval=month`).set(as(desk.admin)).expect(200);
    expect(monthly.body.data.points.length).toBeLessThanOrEqual(2);
  });

  it('distribution by category/priority/status', async () => {
    const d = (await api().get(`${A}/distribution`).set(as(desk.admin)).expect(200)).body.data;
    const cat = Object.fromEntries(d.byCategory.map((c: { key: string; created: number }) => [c.key, c.created]));
    expect(cat).toEqual({ NETWORK: 2, SOFTWARE: 1, HARDWARE: 1 });
    expect(d.byPriority.find((p: { key: string }) => p.key === 'CRITICAL').open).toBe(1);
    expect(d.byStatus.find((p: { key: string }) => p.key === 'RESOLVED').created).toBe(1);
  });

  it('agent performance is paginated and scoped', async () => {
    const res = await api().get(`${A}/agents?limit=2&page=1`).set(as(desk.admin)).expect(200);
    expect(res.body.meta.pagination).toMatchObject({ page: 1, limit: 2, total: 4, totalPages: 2 }); // admin + 3 agents
    const top = res.body.data[0];
    expect(top).toMatchObject({ membershipId: desk.agentA.membershipId, resolved: 1, activeAssigned: 1, slaCompliancePercent: 100 });
    const all = [...res.body.data, ...(await api().get(`${A}/agents?limit=2&page=2`).set(as(desk.admin))).body.data];
    expect(all.map((a: { membershipId: string }) => a.membershipId)).not.toContain(desk.otherOrgAdmin.membershipId);
  });

  it('agent dashboard shows only their own numbers', async () => {
    const res = await api().get(`${A}/me`).set(as(desk.agentA)).expect(200);
    expect(res.body.data.current).toMatchObject({ assigned: 1, breached: 0 });
    expect(res.body.data.performance).toMatchObject({ resolved: 1, slaCompliancePercent: 100 });
    const other = await api().get(`${A}/me`).set(as(desk.agentB)).expect(200);
    expect(other.body.data.current.assigned).toBe(0);
    expect(other.body.data.performance.resolved).toBe(0);
  });

  it('SLA report includes breaches and escalations from the monitor', async () => {
    const t2 = await prisma.ticket.findUniqueOrThrow({ where: { id: ids[1] } });
    await runSlaMonitor(new Date(t2.dueAt.getTime() + 61 * 60_000));
    const res = await api().get(`${A}/sla?to=${new Date(Date.now() + 30 * 86_400_000).toISOString()}`).set(as(desk.admin)).expect(200);
    expect(res.body.data.events.resolutionBreaches).toBeGreaterThanOrEqual(1);
    expect(res.body.data.events.escalations).toBeGreaterThanOrEqual(2);
    expect(res.body.data.byPriority.map((p: { priority: string }) => p.priority)).toEqual(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);
    const other = await api().get(`${A}/sla?to=${new Date(Date.now() + 30 * 86_400_000).toISOString()}`).set(as(desk.otherOrgAdmin)).expect(200);
    // Org B only sees its own SLA events
    const own = await prisma.slaEvent.count({ where: { organizationId: desk.otherOrgAdmin.organizationId, kind: 'RESOLUTION_BREACHED' } });
    expect(other.body.data.events.resolutionBreaches).toBe(own);
    const total = await prisma.slaEvent.count({ where: { kind: 'RESOLUTION_BREACHED' } });
    expect(res.body.data.events.resolutionBreaches).toBe(total - own);
  });

  it('AI usage is per organization', async () => {
    const row = (organizationId: string, operation: string, totalTokens: number, success = true) => ({
      organizationId,
      operation,
      provider: 'mock',
      model: 'mock-1',
      totalTokens,
      latencyMs: 100,
      success,
    });
    await prisma.aiUsage.createMany({
      data: [row(desk.admin.organizationId, 'chat', 100), row(desk.admin.organizationId, 'chat', 50, false), row(desk.admin.organizationId, 'ticket_triage', 30), row(desk.otherOrgAdmin.organizationId, 'chat', 9999)],
    });
    const d = (await api().get(`${A}/ai-usage`).set(as(desk.admin)).expect(200)).body.data;
    expect(d.totals).toEqual({ requests: 3, failures: 1, tokens: 180 });
    expect(d.byOperation[0]).toMatchObject({ operation: 'chat', requests: 2, tokens: 150 });
    expect(d.trend.reduce((s: number, p: { tokens: number }) => s + p.tokens, 0)).toBe(180);
  });

  it('validates date filters', async () => {
    await api().get(`${A}/overview?from=2026-02-01&to=2026-01-01`).set(as(desk.admin)).expect(400);
    await api().get(`${A}/overview?from=2020-01-01&to=2026-01-01`).set(as(desk.admin)).expect(400);
    await api().get(`${A}/overview?from=not-a-date`).set(as(desk.admin)).expect(400);
    const past = await api().get(`${A}/overview?from=2025-01-01&to=2025-02-01`).set(as(desk.admin)).expect(200);
    expect(past.body.data.tickets.createdInRange).toBe(0);
    expect(past.body.data.tickets.total).toBe(4); // snapshot counts are not ranged
  });
});

describe('reports', () => {
  it('ticket report: paginated JSON, filters, and safe CSV export (audited)', async () => {
    const json = await api().get(`${A}/reports/tickets?limit=2`).set(as(desk.admin)).expect(200);
    expect(json.body.data).toHaveLength(2);
    expect(json.body.meta.pagination).toMatchObject({ total: 4, totalPages: 2 });
    const net = await api().get(`${A}/reports/tickets?category=NETWORK`).set(as(desk.admin)).expect(200);
    expect(net.body.data).toHaveLength(2);
    const resolved = await api().get(`${A}/reports/tickets?status=RESOLVED`).set(as(desk.admin)).expect(200);
    expect(resolved.body.data[0]).toMatchObject({ resolutionSlaMet: true, firstResponseSlaMet: true });

    const csv = await api().get(`${A}/reports/tickets?format=csv`).set(as(desk.admin)).expect(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/attachment; filename="smartdesk-tickets-report-/);
    const lines = csv.text.trim().split('\r\n');
    expect(lines).toHaveLength(5);
    expect(csv.text).toContain(`"'=HYPERLINK(""http://evil.example"",""x"")"`); // neutralised formula
    expect(csv.text).not.toContain('Globex');
    expect(await prisma.auditLog.count({ where: { action: 'analytics.report_exported', organizationId: desk.admin.organizationId } })).toBe(1);
  });

  it('other report types (JSON + CSV)', async () => {
    for (const type of ['agents', 'sla', 'categories', 'ai-usage']) {
      await api().get(`${A}/reports/${type}`).set(as(desk.admin)).expect(200);
      const csv = await api().get(`${A}/reports/${type}?format=csv`).set(as(desk.admin)).expect(200);
      expect(csv.headers['content-type']).toMatch(/text\/csv/);
    }
    await api().get(`${A}/reports/secrets`).set(as(desk.admin)).expect(400);
  });
});

describe('Super Admin platform analytics', () => {
  it('platform-wide aggregates for super admins only', async () => {
    const root = await createSuperAdmin();
    const o = (await api().get(`${P}/analytics/overview`).set(bearer(root.accessToken)).expect(200)).body.data;
    expect(o).toMatchObject({ organizations: 2, tickets: 5, ticketsInRange: 5, orgsWithTickets: 2 });
    expect(o.users).toBeGreaterThanOrEqual(9);

    const orgs = await api().get(`${P}/analytics/organizations?limit=1&sort=tickets`).set(bearer(root.accessToken)).expect(200);
    expect(orgs.body.meta.pagination).toMatchObject({ total: 2, totalPages: 2 });
    expect(orgs.body.data[0]).toMatchObject({ name: 'Acme IT', ticketsInRange: 4 });
    const search = await api().get(`${P}/analytics/organizations?search=glob`).set(bearer(root.accessToken)).expect(200);
    expect(search.body.data.map((x: { name: string }) => x.name)).toEqual(['Globex']);
    await api().get(`${P}/analytics/organizations?search=${encodeURIComponent('%')}`).set(bearer(root.accessToken)).expect(200)
      .then((r) => expect(r.body.data).toHaveLength(0));

    const trends = await api().get(`${P}/analytics/trends`).set(bearer(root.accessToken)).expect(200);
    expect(trends.body.data.points.reduce((s: number, p: { tickets: number }) => s + p.tickets, 0)).toBe(5);
    await api().get(`${P}/analytics/ai-usage`).set(bearer(root.accessToken)).expect(200);

    const sys = await api().get(`${P}/system`).set(bearer(root.accessToken)).expect(200);
    expect(sys.body.data).toMatchObject({ status: 'ok', database: { ok: true }, queues: { mode: 'in-process' } });
    const text = JSON.stringify(sys.body.data);
    for (const k of ['JWT_SECRET', 'SMTP_PASSWORD', 'GROQ_API_KEY', 'GEMINI_API_KEY', 'DATA_ENCRYPTION_KEY', 'DATABASE_URL']) {
      const v = process.env[k];
      if (v && v.length > 3) expect(text).not.toContain(v);
    }

    // Tenant IT admins can never reach platform analytics
    for (const path of ['analytics/overview', 'analytics/organizations', 'analytics/trends', 'analytics/ai-usage', 'system']) {
      await api().get(`${P}/${path}`).set(as(desk.admin)).expect(403);
    }
  });
});
