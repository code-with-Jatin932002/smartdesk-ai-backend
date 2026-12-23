import { prisma } from '../../config/prisma.js';
import { buildPaginationMeta } from '../../utils/pagination.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { TenantAuthContext } from '../../types/auth.js';
import { table } from '../kb/kb-vector-store.js';
import { normalizeSettings } from '../organizations/organization-settings.js';
import { formatTicketNumber } from '../tickets/tickets.constants.js';
import { resolveRange, type PagedRangeQuery, type Range, type RangeQuery, type ReportQuery } from './analytics.schemas.js';

/**
 * Tenant analytics. Every query is a PostgreSQL aggregation filtered by the organization from
 * the authenticated membership (never from the client) – raw SQL bypasses tenantDb, so the
 * `"organizationId" = ${orgId}` predicate is present in EVERY statement below. Queries are
 * range-bounded and use the (organizationId, createdAt/resolvedAt/status) indexes.
 */

const sql = Prisma.sql;
const T = () => table('tickets');
const OPEN_STATUSES = ['OPEN', 'IN_PROGRESS', 'PENDING', 'REOPENED'];
const RUNNING = ['OPEN', 'IN_PROGRESS', 'REOPENED'];
const list = (values: string[]) => Prisma.join(values.map((v) => sql`${v}`));
const pct = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);
const round = (n: number | null) => (n === null ? null : Math.round(n));

async function orgTimezone(organizationId: string): Promise<string> {
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { settings: true } });
  return normalizeSettings(org.settings).sla.businessHours.timezone;
}

/** Bucketed series in the organization's time zone. */
function series(range: Range, tz: string) {
  return sql`SELECT generate_series(
      date_trunc(${range.interval}, ${range.from}::timestamptz AT TIME ZONE ${tz}),
      date_trunc(${range.interval}, ${range.to}::timestamptz AT TIME ZONE ${tz}),
      (${'1 ' + range.interval})::interval) AS bucket`;
}
const bucketOf = (col: Prisma.Sql, range: Range, tz: string) => sql`date_trunc(${range.interval}, ${col} AT TIME ZONE ${tz})`;
const rangeMeta = (r: Range) => ({ from: r.from.toISOString(), to: r.to.toISOString(), interval: r.interval });

// ─────────────────────────────── IT Admin ───────────────────────────────

export async function overview(auth: TenantAuthContext, q: RangeQuery) {
  const r = resolveRange(q);
  const org = auth.organizationId;
  const [row] = await prisma.$queryRaw<Record<string, number | null>[]>(sql`
    SELECT
      count(*)::int AS "totalTickets",
      count(*) FILTER (WHERE status::text IN (${list(OPEN_STATUSES)}))::int AS "openTickets",
      count(*) FILTER (WHERE status::text = 'OPEN')::int AS "open",
      count(*) FILTER (WHERE status::text = 'IN_PROGRESS')::int AS "inProgress",
      count(*) FILTER (WHERE status::text = 'PENDING')::int AS "pending",
      count(*) FILTER (WHERE status::text = 'REOPENED')::int AS "reopened",
      count(*) FILTER (WHERE status::text IN ('RESOLVED', 'CLOSED'))::int AS "resolvedOrClosed",
      count(*) FILTER (WHERE priority::text = 'CRITICAL' AND status::text IN (${list(OPEN_STATUSES)}))::int AS "criticalOpen",
      count(*) FILTER (WHERE status::text IN (${list(RUNNING)}) AND "dueAt" < now())::int AS "breachedOpen",
      count(*) FILTER (WHERE "assigneeMembershipId" IS NULL AND status::text IN (${list(OPEN_STATUSES)}))::int AS "unassigned",
      count(*) FILTER (WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to})::int AS "createdInRange",
      count(*) FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to})::int AS "resolvedInRange",
      count(*) FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to} AND "resolvedAt" <= "dueAt")::int AS "resolvedWithinSla",
      avg(EXTRACT(EPOCH FROM ("resolvedAt" - "createdAt")) / 60 - "slaPausedSeconds" / 60.0)
        FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to})::float8 AS "avgResolutionMinutes",
      count(*) FILTER (WHERE "firstResponseAt" >= ${r.from} AND "firstResponseAt" < ${r.to})::int AS "respondedInRange",
      count(*) FILTER (WHERE "firstResponseAt" >= ${r.from} AND "firstResponseAt" < ${r.to} AND "firstResponseAt" <= "firstResponseDueAt")::int AS "respondedWithinSla",
      avg(EXTRACT(EPOCH FROM ("firstResponseAt" - "createdAt")) / 60)
        FILTER (WHERE "firstResponseAt" >= ${r.from} AND "firstResponseAt" < ${r.to})::float8 AS "avgFirstResponseMinutes"
    FROM ${T()} WHERE "organizationId" = ${org}::uuid`);
  const v = row!;
  return {
    range: rangeMeta(r),
    tickets: {
      total: v.totalTickets,
      open: v.open,
      inProgress: v.inProgress,
      pending: v.pending,
      reopened: v.reopened,
      openTotal: v.openTickets,
      resolved: v.resolvedOrClosed,
      criticalOpen: v.criticalOpen,
      breachedOpen: v.breachedOpen,
      unassigned: v.unassigned,
      createdInRange: v.createdInRange,
      resolvedInRange: v.resolvedInRange,
    },
    sla: {
      resolutionCompliancePercent: pct(v.resolvedWithinSla!, v.resolvedInRange!),
      firstResponseCompliancePercent: pct(v.respondedWithinSla!, v.respondedInRange!),
      avgResolutionMinutes: round(v.avgResolutionMinutes ?? null),
      avgFirstResponseMinutes: round(v.avgFirstResponseMinutes ?? null),
    },
  };
}

export async function trends(auth: TenantAuthContext, q: RangeQuery) {
  const r = resolveRange(q);
  const tz = await orgTimezone(auth.organizationId);
  const org = auth.organizationId;
  const rows = await prisma.$queryRaw<{ bucket: string; created: number; resolved: number; breached: number }[]>(sql`
    WITH s AS (${series(r, tz)}),
    c AS (
      SELECT ${bucketOf(sql`"createdAt"`, r, tz)} AS bucket, count(*)::int AS n FROM ${T()}
      WHERE "organizationId" = ${org}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1),
    v AS (
      SELECT ${bucketOf(sql`"resolvedAt"`, r, tz)} AS bucket, count(*)::int AS n,
             count(*) FILTER (WHERE "resolvedAt" > "dueAt")::int AS late FROM ${T()}
      WHERE "organizationId" = ${org}::uuid AND "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to} GROUP BY 1)
    SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, coalesce(c.n, 0)::int AS created, coalesce(v.n, 0)::int AS resolved, coalesce(v.late, 0)::int AS breached
    FROM s LEFT JOIN c ON c.bucket = s.bucket LEFT JOIN v ON v.bucket = s.bucket ORDER BY s.bucket`);
  return { range: rangeMeta(r), timezone: tz, points: rows };
}

export async function distribution(auth: TenantAuthContext, q: RangeQuery) {
  const r = resolveRange(q);
  const org = auth.organizationId;
  const by = (col: 'category' | 'priority' | 'status') =>
    prisma.$queryRaw<{ key: string; created: number; open: number; resolved: number; avgResolutionMinutes: number | null; slaMet: number }[]>(sql`
      SELECT ${Prisma.raw(`"${col}"`)}::text AS key,
        count(*) FILTER (WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to})::int AS created,
        count(*) FILTER (WHERE status::text IN (${list(OPEN_STATUSES)}))::int AS open,
        count(*) FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to})::int AS resolved,
        count(*) FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to} AND "resolvedAt" <= "dueAt")::int AS "slaMet",
        avg(EXTRACT(EPOCH FROM ("resolvedAt" - "createdAt")) / 60 - "slaPausedSeconds" / 60.0)
          FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to})::float8 AS "avgResolutionMinutes"
      FROM ${T()} WHERE "organizationId" = ${org}::uuid
        AND ("createdAt" >= ${r.from} OR status::text IN (${list(OPEN_STATUSES)}) OR "resolvedAt" >= ${r.from})
      GROUP BY 1 ORDER BY created DESC, key`);
  const shape = (rows: Awaited<ReturnType<typeof by>>) =>
    rows.map((x) => ({ key: x.key, created: x.created, open: x.open, resolved: x.resolved, avgResolutionMinutes: round(x.avgResolutionMinutes), slaCompliancePercent: pct(x.slaMet, x.resolved) }));
  const [category, priority, status] = await Promise.all([by('category'), by('priority'), by('status')]);
  return { range: rangeMeta(r), byCategory: shape(category), byPriority: shape(priority), byStatus: shape(status) };
}

interface AgentRow {
  membershipId: string;
  firstName: string;
  lastName: string;
  role: string;
  status: string;
  activeAssigned: number;
  pending: number;
  resolved: number;
  resolvedWithinSla: number;
  avgResolutionMinutes: number | null;
  avgFirstResponseMinutes: number | null;
  reopenedAfterResolve: number;
}

function agentQuery(org: string, r: Range, extra: Prisma.Sql = sql``) {
  return sql`
    WITH staff AS (
      SELECT m.id, u."firstName", u."lastName", m.role::text AS role, m.status::text AS status
      FROM ${table('memberships')} m JOIN ${table('users')} u ON u.id = m."userId"
      WHERE m."organizationId" = ${org}::uuid AND m.role::text IN ('IT_ADMIN', 'IT_SUPPORT_AGENT') ${extra}),
    active AS (
      SELECT "assigneeMembershipId" AS id, count(*)::int AS n, count(*) FILTER (WHERE status::text = 'PENDING')::int AS pending
      FROM ${T()} WHERE "organizationId" = ${org}::uuid AND status::text IN (${list(OPEN_STATUSES)}) AND "assigneeMembershipId" IS NOT NULL GROUP BY 1),
    res AS (
      SELECT "resolvedByMembershipId" AS id, count(*)::int AS n,
        count(*) FILTER (WHERE "resolvedAt" <= "dueAt")::int AS met,
        count(*) FILTER (WHERE "reopenCount" > 0)::int AS reopened,
        avg(EXTRACT(EPOCH FROM ("resolvedAt" - "createdAt")) / 60 - "slaPausedSeconds" / 60.0)::float8 AS avg_res
      FROM ${T()} WHERE "organizationId" = ${org}::uuid AND "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to} AND "resolvedByMembershipId" IS NOT NULL GROUP BY 1),
    fr AS (
      SELECT "assigneeMembershipId" AS id, avg(EXTRACT(EPOCH FROM ("firstResponseAt" - "createdAt")) / 60)::float8 AS avg_fr
      FROM ${T()} WHERE "organizationId" = ${org}::uuid AND "firstResponseAt" >= ${r.from} AND "firstResponseAt" < ${r.to} AND "assigneeMembershipId" IS NOT NULL GROUP BY 1)
    SELECT s.id AS "membershipId", s."firstName", s."lastName", s.role, s.status,
      coalesce(a.n, 0)::int AS "activeAssigned", coalesce(a.pending, 0)::int AS pending,
      coalesce(res.n, 0)::int AS resolved, coalesce(res.met, 0)::int AS "resolvedWithinSla",
      res.avg_res AS "avgResolutionMinutes", fr.avg_fr AS "avgFirstResponseMinutes", coalesce(res.reopened, 0)::int AS "reopenedAfterResolve"
    FROM staff s LEFT JOIN active a ON a.id = s.id LEFT JOIN res ON res.id = s.id LEFT JOIN fr ON fr.id = s.id`;
}

const toAgentDto = (a: AgentRow) => ({
  membershipId: a.membershipId,
  name: `${a.firstName} ${a.lastName}`.trim(),
  role: a.role,
  status: a.status,
  activeAssigned: a.activeAssigned,
  pending: a.pending,
  resolved: a.resolved,
  slaCompliancePercent: pct(a.resolvedWithinSla, a.resolved),
  avgResolutionMinutes: round(a.avgResolutionMinutes),
  avgFirstResponseMinutes: round(a.avgFirstResponseMinutes),
  reopenedAfterResolve: a.reopenedAfterResolve,
});

export async function agentPerformance(auth: TenantAuthContext, q: PagedRangeQuery) {
  const r = resolveRange(q);
  const org = auth.organizationId;
  const [rows, [count]] = await Promise.all([
    prisma.$queryRaw<AgentRow[]>(sql`${agentQuery(org, r)} ORDER BY resolved DESC, "activeAssigned" DESC, s."firstName", s.id LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`),
    prisma.$queryRaw<{ n: number }[]>(sql`SELECT count(*)::int AS n FROM ${table('memberships')} WHERE "organizationId" = ${org}::uuid AND role::text IN ('IT_ADMIN', 'IT_SUPPORT_AGENT')`),
  ]);
  return { range: rangeMeta(r), items: rows.map(toAgentDto), meta: buildPaginationMeta(count!.n, q) };
}

export async function slaReport(auth: TenantAuthContext, q: RangeQuery) {
  const r = resolveRange(q);
  const org = auth.organizationId;
  const [byPriority, events, openRisk] = await Promise.all([
    prisma.$queryRaw<{ priority: string; resolved: number; met: number; responded: number; respondedMet: number; avgResolutionMinutes: number | null }[]>(sql`
      SELECT priority::text AS priority,
        count(*) FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to})::int AS resolved,
        count(*) FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to} AND "resolvedAt" <= "dueAt")::int AS met,
        count(*) FILTER (WHERE "firstResponseAt" >= ${r.from} AND "firstResponseAt" < ${r.to})::int AS responded,
        count(*) FILTER (WHERE "firstResponseAt" >= ${r.from} AND "firstResponseAt" < ${r.to} AND "firstResponseAt" <= "firstResponseDueAt")::int AS "respondedMet",
        avg(EXTRACT(EPOCH FROM ("resolvedAt" - "createdAt")) / 60 - "slaPausedSeconds" / 60.0) FILTER (WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to})::float8 AS "avgResolutionMinutes"
      FROM ${T()} WHERE "organizationId" = ${org}::uuid AND ("resolvedAt" >= ${r.from} OR "firstResponseAt" >= ${r.from})
      GROUP BY 1`),
    prisma.$queryRaw<{ kind: string; n: number }[]>(sql`
      SELECT kind::text AS kind, count(*)::int AS n FROM ${table('sla_events')}
      WHERE "organizationId" = ${org}::uuid AND "occurredAt" >= ${r.from} AND "occurredAt" < ${r.to} GROUP BY 1`),
    prisma.$queryRaw<{ breached: number; atRiskSoon: number; paused: number }[]>(sql`
      SELECT count(*) FILTER (WHERE status::text IN (${list(RUNNING)}) AND "dueAt" < now())::int AS breached,
             count(*) FILTER (WHERE status::text IN (${list(RUNNING)}) AND "dueAt" >= now() AND "dueAt" < now() + interval '4 hours')::int AS "atRiskSoon",
             count(*) FILTER (WHERE status::text = 'PENDING')::int AS paused
      FROM ${T()} WHERE "organizationId" = ${org}::uuid AND status::text IN (${list(OPEN_STATUSES)})`),
  ]);
  const order = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
  const ev = Object.fromEntries(events.map((e) => [e.kind, e.n]));
  return {
    range: rangeMeta(r),
    byPriority: order.map((p) => {
      const x = byPriority.find((b) => b.priority === p);
      return {
        priority: p,
        resolved: x?.resolved ?? 0,
        resolutionCompliancePercent: x ? pct(x.met, x.resolved) : null,
        firstResponseCompliancePercent: x ? pct(x.respondedMet, x.responded) : null,
        avgResolutionMinutes: round(x?.avgResolutionMinutes ?? null),
      };
    }),
    events: {
      firstResponseWarnings: ev.FIRST_RESPONSE_WARNING ?? 0,
      firstResponseBreaches: ev.FIRST_RESPONSE_BREACHED ?? 0,
      resolutionWarnings: ev.RESOLUTION_WARNING ?? 0,
      resolutionBreaches: ev.RESOLUTION_BREACHED ?? 0,
      escalations: ev.ESCALATED ?? 0,
    },
    openTickets: openRisk[0]!,
  };
}

export async function aiUsage(auth: TenantAuthContext, q: RangeQuery, organizationId = auth.organizationId) {
  return aiUsageFor(organizationId, resolveRange(q), await orgTimezone(organizationId));
}

async function aiUsageFor(org: string, r: Range, tz: string) {
  const [byOperation, trend, chat, feedback, insights] = await Promise.all([
    prisma.$queryRaw<{ operation: string; requests: number; failures: number; tokens: number; avgLatencyMs: number | null }[]>(sql`
      SELECT operation, count(*)::int AS requests, count(*) FILTER (WHERE NOT success)::int AS failures,
             coalesce(sum("totalTokens"), 0)::int AS tokens, avg("latencyMs")::float8 AS "avgLatencyMs"
      FROM ${table('ai_usage')} WHERE "organizationId" = ${org}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to}
      GROUP BY 1 ORDER BY tokens DESC`),
    prisma.$queryRaw<{ bucket: string; requests: number; tokens: number }[]>(sql`
      WITH s AS (${series(r, tz)}),
      u AS (SELECT ${bucketOf(sql`"createdAt"`, r, tz)} AS bucket, count(*)::int AS requests, coalesce(sum("totalTokens"), 0)::int AS tokens
            FROM ${table('ai_usage')} WHERE "organizationId" = ${org}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1)
      SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, coalesce(u.requests, 0)::int AS requests, coalesce(u.tokens, 0)::int AS tokens
      FROM s LEFT JOIN u ON u.bucket = s.bucket ORDER BY s.bucket`),
    prisma.$queryRaw<{ conversations: number; resolvedByAi: number; escalated: number }[]>(sql`
      SELECT count(*)::int AS conversations,
             count(*) FILTER (WHERE status::text = 'RESOLVED')::int AS "resolvedByAi",
             count(*) FILTER (WHERE "ticketId" IS NOT NULL)::int AS escalated
      FROM ${table('conversations')} WHERE "organizationId" = ${org}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to}`),
    prisma.$queryRaw<{ helpful: number; notHelpful: number }[]>(sql`
      SELECT count(*) FILTER (WHERE helpful IS TRUE)::int AS helpful, count(*) FILTER (WHERE helpful IS FALSE)::int AS "notHelpful"
      FROM ${table('conversation_messages')} WHERE "organizationId" = ${org}::uuid AND "feedbackAt" >= ${r.from} AND "feedbackAt" < ${r.to}`),
    prisma.$queryRaw<{ kind: string; decision: string; n: number }[]>(sql`
      SELECT kind::text AS kind, decision::text AS decision, count(*)::int AS n FROM ${table('ticket_ai_insights')}
      WHERE "organizationId" = ${org}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1, 2`),
  ]);
  const c = chat[0]!;
  const f = feedback[0]!;
  const kinds = [...new Set(insights.map((i) => i.kind))];
  return {
    range: rangeMeta(r),
    totals: {
      requests: byOperation.reduce((s, o) => s + o.requests, 0),
      failures: byOperation.reduce((s, o) => s + o.failures, 0),
      tokens: byOperation.reduce((s, o) => s + o.tokens, 0),
    },
    byOperation: byOperation.map((o) => ({ ...o, avgLatencyMs: round(o.avgLatencyMs) })),
    trend,
    chatbot: {
      conversations: c.conversations,
      resolvedByAi: c.resolvedByAi,
      escalatedToTicket: c.escalated,
      selfServiceRatePercent: pct(c.resolvedByAi, c.conversations),
      helpfulFeedback: f.helpful,
      notHelpfulFeedback: f.notHelpful,
      helpfulPercent: pct(f.helpful, f.helpful + f.notHelpful),
    },
    ticketAi: kinds.map((kind) => {
      const of = (d: string) => insights.find((i) => i.kind === kind && i.decision === d)?.n ?? 0;
      const decided = of('ACCEPTED') + of('OVERRIDDEN') + of('DISMISSED');
      return { kind, generated: insights.filter((i) => i.kind === kind).reduce((s, i) => s + i.n, 0), accepted: of('ACCEPTED'), overridden: of('OVERRIDDEN'), dismissed: of('DISMISSED'), pending: of('PENDING'), acceptancePercent: pct(of('ACCEPTED'), decided) };
    }),
  };
}

// ─────────────────────────────── Agent (own data only) ───────────────────────────────

export async function myStats(auth: TenantAuthContext, q: RangeQuery) {
  const r = resolveRange(q);
  const tz = await orgTimezone(auth.organizationId);
  const org = auth.organizationId;
  const me = auth.membershipId;
  const [[mine], [statsRow], trend] = await Promise.all([
    prisma.$queryRaw<{ assigned: number; open: number; inProgress: number; pending: number; breached: number; dueSoon: number }[]>(sql`
      SELECT count(*)::int AS assigned,
        count(*) FILTER (WHERE status::text IN ('OPEN', 'REOPENED'))::int AS open,
        count(*) FILTER (WHERE status::text = 'IN_PROGRESS')::int AS "inProgress",
        count(*) FILTER (WHERE status::text = 'PENDING')::int AS pending,
        count(*) FILTER (WHERE status::text IN (${list(RUNNING)}) AND "dueAt" < now())::int AS breached,
        count(*) FILTER (WHERE status::text IN (${list(RUNNING)}) AND "dueAt" >= now() AND "dueAt" < now() + interval '4 hours')::int AS "dueSoon"
      FROM ${T()} WHERE "organizationId" = ${org}::uuid AND "assigneeMembershipId" = ${me}::uuid AND status::text IN (${list(OPEN_STATUSES)})`),
    prisma.$queryRaw<AgentRow[]>(sql`${agentQuery(org, r, sql`AND m.id = ${me}::uuid`)}`),
    prisma.$queryRaw<{ bucket: string; resolved: number }[]>(sql`
      WITH s AS (${series(r, tz)}),
      v AS (SELECT ${bucketOf(sql`"resolvedAt"`, r, tz)} AS bucket, count(*)::int AS n FROM ${T()}
            WHERE "organizationId" = ${org}::uuid AND "resolvedByMembershipId" = ${me}::uuid AND "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.to} GROUP BY 1)
      SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, coalesce(v.n, 0)::int AS resolved FROM s LEFT JOIN v ON v.bucket = s.bucket ORDER BY s.bucket`),
  ]);
  const perf = statsRow ? toAgentDto(statsRow) : null;
  return {
    range: rangeMeta(r),
    current: mine!,
    performance: perf && {
      resolved: perf.resolved,
      slaCompliancePercent: perf.slaCompliancePercent,
      avgResolutionMinutes: perf.avgResolutionMinutes,
      avgFirstResponseMinutes: perf.avgFirstResponseMinutes,
      reopenedAfterResolve: perf.reopenedAfterResolve,
    },
    trend,
  };
}

// ─────────────────────────────── Reports ───────────────────────────────

export async function ticketReport(auth: TenantAuthContext, q: ReportQuery, maxRows?: number) {
  const r = resolveRange(q);
  const org = auth.organizationId;
  const filters = sql`"organizationId" = ${org}::uuid AND "createdAt" >= ${r.from} AND "createdAt" < ${r.to}
    ${q.status ? sql`AND status::text = ${q.status}` : sql``}
    ${q.priority ? sql`AND priority::text = ${q.priority}` : sql``}
    ${q.category ? sql`AND category::text = ${q.category}` : sql``}`;
  const limit = maxRows ?? q.limit;
  const offset = maxRows ? 0 : (q.page - 1) * q.limit;
  const [rows, [count]] = await Promise.all([
    prisma.$queryRaw<
      {
        id: string;
        number: number;
        subject: string;
        category: string;
        priority: string;
        status: string;
        createdAt: Date;
        firstResponseAt: Date | null;
        firstResponseDueAt: Date;
        resolvedAt: Date | null;
        dueAt: Date;
        reopenCount: number;
        escalationLevel: number;
        requester: string | null;
        assignee: string | null;
        team: string | null;
      }[]
    >(sql`
      SELECT t.id, t.number, t.subject, t.category::text AS category, t.priority::text AS priority, t.status::text AS status,
             t."createdAt", t."firstResponseAt", t."firstResponseDueAt", t."resolvedAt", t."dueAt", t."reopenCount", t."escalationLevel",
             trim(ru."firstName" || ' ' || ru."lastName") AS requester, trim(au."firstName" || ' ' || au."lastName") AS assignee, tm.name AS team
      FROM (SELECT * FROM ${T()} WHERE ${filters} ORDER BY "createdAt" DESC, id LIMIT ${limit} OFFSET ${offset}) t
      JOIN ${table('memberships')} rm ON rm.id = t."requesterMembershipId" AND rm."organizationId" = t."organizationId"
      JOIN ${table('users')} ru ON ru.id = rm."userId"
      LEFT JOIN ${table('memberships')} am ON am.id = t."assigneeMembershipId" AND am."organizationId" = t."organizationId"
      LEFT JOIN ${table('users')} au ON au.id = am."userId"
      LEFT JOIN ${table('teams')} tm ON tm.id = t."teamId" AND tm."organizationId" = t."organizationId"
      ORDER BY t."createdAt" DESC, t.id`),
    prisma.$queryRaw<{ n: number }[]>(sql`SELECT count(*)::int AS n FROM ${T()} WHERE ${filters}`),
  ]);
  const now = Date.now();
  const items = rows.map((t) => {
    const end = t.resolvedAt?.getTime() ?? now;
    return {
      id: t.id,
      ticketNumber: formatTicketNumber(t.number),
      subject: t.subject,
      category: t.category,
      priority: t.priority,
      status: t.status,
      requester: t.requester,
      assignee: t.assignee,
      team: t.team,
      createdAt: t.createdAt.toISOString(),
      firstResponseAt: t.firstResponseAt?.toISOString() ?? null,
      resolvedAt: t.resolvedAt?.toISOString() ?? null,
      resolutionMinutes: t.resolvedAt ? Math.round((t.resolvedAt.getTime() - t.createdAt.getTime()) / 60_000) : null,
      firstResponseSlaMet: t.firstResponseAt ? t.firstResponseAt <= t.firstResponseDueAt : now <= t.firstResponseDueAt.getTime() ? null : false,
      resolutionSlaMet: t.resolvedAt ? end <= t.dueAt.getTime() : now <= t.dueAt.getTime() ? null : false,
      reopenCount: t.reopenCount,
      escalationLevel: t.escalationLevel,
    };
  });
  return { range: rangeMeta(r), items, meta: buildPaginationMeta(count!.n, maxRows ? { page: 1, limit: q.limit } : q) };
}
