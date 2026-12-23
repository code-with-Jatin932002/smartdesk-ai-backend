import { config } from '../../config/index.js';
import { prisma } from '../../config/prisma.js';
import { buildPaginationMeta } from '../../utils/pagination.js';
import { Prisma } from '../../generated/prisma/client.js';
import { usesDurableQueue } from '../../jobs/task-queue.js';
import { getChatProviders, getEmbeddingProvider } from '../../services/ai/ai.registry.js';
import { table } from '../kb/kb-vector-store.js';
import { resolveRange, type PlatformOrgsQuery, type Range, type RangeQuery } from './analytics.schemas.js';

/**
 * Platform-wide analytics for SUPER_ADMIN only. Aggregates only (counts, sums): no ticket
 * contents, no personal data of tenant users, no secrets.
 */
const sql = Prisma.sql;
const rangeMeta = (r: Range) => ({ from: r.from.toISOString(), to: r.to.toISOString(), interval: r.interval });

export async function platformOverview(q: RangeQuery) {
  const r = resolveRange(q);
  const [[row]] = await Promise.all([
    prisma.$queryRaw<Record<string, number>[]>(sql`
      SELECT
        (SELECT count(*)::int FROM ${table('organizations')}) AS "organizations",
        (SELECT count(*)::int FROM ${table('organizations')} WHERE "isActive") AS "activeOrganizations",
        (SELECT count(*)::int FROM ${table('organizations')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to}) AS "newOrganizations",
        (SELECT count(*)::int FROM ${table('users')}) AS "users",
        (SELECT count(*)::int FROM ${table('users')} WHERE "isActive") AS "activeUsers",
        (SELECT count(*)::int FROM ${table('users')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to}) AS "newUsers",
        (SELECT count(*)::int FROM ${table('memberships')} WHERE status::text = 'ACTIVE') AS "activeMemberships",
        (SELECT count(*)::int FROM ${table('tickets')}) AS "tickets",
        (SELECT count(*)::int FROM ${table('tickets')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to}) AS "ticketsInRange",
        (SELECT count(*)::int FROM ${table('tickets')} WHERE status::text IN ('OPEN', 'IN_PROGRESS', 'PENDING', 'REOPENED')) AS "openTickets",
        (SELECT count(DISTINCT "organizationId")::int FROM ${table('tickets')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to}) AS "orgsWithTickets",
        (SELECT count(*)::int FROM ${table('ai_usage')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to}) AS "aiRequests",
        (SELECT coalesce(sum("totalTokens"), 0)::int FROM ${table('ai_usage')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to}) AS "aiTokens",
        (SELECT count(*)::int FROM ${table('conversations')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to}) AS "conversations",
        (SELECT count(*)::int FROM ${table('kb_articles')} WHERE status::text = 'PUBLISHED') AS "publishedArticles"`),
  ]);
  return { range: rangeMeta(r), ...row! };
}

export async function platformTrends(q: RangeQuery) {
  const r = resolveRange(q);
  const bucket = (col: string) => sql`date_trunc(${r.interval}, ${Prisma.raw(`"${col}"`)} AT TIME ZONE 'UTC')`;
  const rows = await prisma.$queryRaw<{ bucket: string; tickets: number; organizations: number; users: number; aiRequests: number; aiTokens: number }[]>(sql`
    WITH s AS (SELECT generate_series(date_trunc(${r.interval}, ${r.from}::timestamptz AT TIME ZONE 'UTC'), date_trunc(${r.interval}, ${r.to}::timestamptz AT TIME ZONE 'UTC'), (${'1 ' + r.interval})::interval) AS bucket),
    t AS (SELECT ${bucket('createdAt')} AS bucket, count(*)::int AS n FROM ${table('tickets')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1),
    o AS (SELECT ${bucket('createdAt')} AS bucket, count(*)::int AS n FROM ${table('organizations')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1),
    u AS (SELECT ${bucket('createdAt')} AS bucket, count(*)::int AS n FROM ${table('users')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1),
    a AS (SELECT ${bucket('createdAt')} AS bucket, count(*)::int AS n, coalesce(sum("totalTokens"), 0)::int AS tokens FROM ${table('ai_usage')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1)
    SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, coalesce(t.n, 0)::int AS tickets, coalesce(o.n, 0)::int AS organizations,
           coalesce(u.n, 0)::int AS users, coalesce(a.n, 0)::int AS "aiRequests", coalesce(a.tokens, 0)::int AS "aiTokens"
    FROM s LEFT JOIN t ON t.bucket = s.bucket LEFT JOIN o ON o.bucket = s.bucket LEFT JOIN u ON u.bucket = s.bucket LEFT JOIN a ON a.bucket = s.bucket
    ORDER BY s.bucket`);
  return { range: rangeMeta(r), points: rows };
}

const ORG_SORT: Record<PlatformOrgsQuery['sort'], string> = {
  tickets: '"ticketsInRange" DESC, o.name',
  members: '"activeMembers" DESC, o.name',
  aiTokens: '"aiTokens" DESC, o.name',
  name: 'o.name ASC',
  lastActivity: '"lastActivityAt" DESC NULLS LAST, o.name',
};

export async function organizationActivity(q: PlatformOrgsQuery) {
  const r = resolveRange(q);
  const search = q.search ? sql`AND o.name ILIKE ${'%' + q.search.replace(/[\\%_]/g, (c) => '\\' + c) + '%'}` : sql``;
  const [rows, [count]] = await Promise.all([
    prisma.$queryRaw<Record<string, unknown>[]>(sql`
      SELECT o.id, o.name, o.slug, o."isActive", o."createdAt",
        (SELECT count(*)::int FROM ${table('memberships')} m WHERE m."organizationId" = o.id AND m.status::text = 'ACTIVE') AS "activeMembers",
        (SELECT count(*)::int FROM ${table('tickets')} t WHERE t."organizationId" = o.id AND t."createdAt" >= ${r.from} AND t."createdAt" < ${r.to}) AS "ticketsInRange",
        (SELECT count(*)::int FROM ${table('tickets')} t WHERE t."organizationId" = o.id AND t.status::text IN ('OPEN', 'IN_PROGRESS', 'PENDING', 'REOPENED')) AS "openTickets",
        (SELECT count(*)::int FROM ${table('ai_usage')} a WHERE a."organizationId" = o.id AND a."createdAt" >= ${r.from} AND a."createdAt" < ${r.to}) AS "aiRequests",
        (SELECT coalesce(sum(a."totalTokens"), 0)::int FROM ${table('ai_usage')} a WHERE a."organizationId" = o.id AND a."createdAt" >= ${r.from} AND a."createdAt" < ${r.to}) AS "aiTokens",
        (SELECT max(t."lastActivityAt") FROM ${table('tickets')} t WHERE t."organizationId" = o.id) AS "lastActivityAt"
      FROM ${table('organizations')} o WHERE true ${search}
      ORDER BY ${Prisma.raw(ORG_SORT[q.sort])}, o.id
      LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`),
    prisma.$queryRaw<{ n: number }[]>(sql`SELECT count(*)::int AS n FROM ${table('organizations')} o WHERE true ${search}`),
  ]);
  return { range: rangeMeta(r), items: rows, meta: buildPaginationMeta(count!.n, q) };
}

export async function platformAiUsage(q: RangeQuery) {
  const r = resolveRange(q);
  const [byOperation, byProvider, topOrgs] = await Promise.all([
    prisma.$queryRaw<{ operation: string; requests: number; failures: number; tokens: number; avgLatencyMs: number | null }[]>(sql`
      SELECT operation, count(*)::int AS requests, count(*) FILTER (WHERE NOT success)::int AS failures, coalesce(sum("totalTokens"), 0)::int AS tokens, round(avg("latencyMs"))::int AS "avgLatencyMs"
      FROM ${table('ai_usage')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1 ORDER BY tokens DESC`),
    prisma.$queryRaw<{ provider: string; model: string; requests: number; failures: number; tokens: number }[]>(sql`
      SELECT provider, model, count(*)::int AS requests, count(*) FILTER (WHERE NOT success)::int AS failures, coalesce(sum("totalTokens"), 0)::int AS tokens
      FROM ${table('ai_usage')} WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.to} GROUP BY 1, 2 ORDER BY requests DESC`),
    prisma.$queryRaw<{ organizationId: string; name: string; requests: number; tokens: number }[]>(sql`
      SELECT a."organizationId", o.name, count(*)::int AS requests, coalesce(sum(a."totalTokens"), 0)::int AS tokens
      FROM ${table('ai_usage')} a JOIN ${table('organizations')} o ON o.id = a."organizationId"
      WHERE a."createdAt" >= ${r.from} AND a."createdAt" < ${r.to} GROUP BY 1, 2 ORDER BY tokens DESC LIMIT 10`),
  ]);
  return { range: rangeMeta(r), byOperation, byProvider, topOrganizations: topOrgs };
}

/** System monitoring snapshot. Configuration is reported as booleans/names only – never values. */
export async function systemStatus() {
  const started = Date.now();
  let database: { ok: boolean; latencyMs: number | null } = { ok: false, latencyMs: null };
  try {
    await prisma.$queryRaw`SELECT 1`;
    database = { ok: true, latencyMs: Date.now() - started };
  } catch {
    /* reported as not ok */
  }
  const [[n], [kb], [sla]] = await Promise.all([
    prisma.$queryRaw<{ pending: number; failed: number; sent24h: number; outboxBacklog: number }[]>(sql`
      SELECT (SELECT count(*)::int FROM ${table('notifications')} WHERE "emailStatus"::text = 'PENDING') AS pending,
             (SELECT count(*)::int FROM ${table('notifications')} WHERE "emailStatus"::text = 'FAILED' AND "createdAt" >= now() - interval '24 hours') AS failed,
             (SELECT count(*)::int FROM ${table('notifications')} WHERE "emailSentAt" >= now() - interval '24 hours') AS "sent24h",
             (SELECT count(*)::int FROM ${table('ticket_activities')} WHERE "notificationProcessedAt" IS NULL) AS "outboxBacklog"`),
    prisma.$queryRaw<{ pending: number; failed: number }[]>(sql`
      SELECT count(*) FILTER (WHERE "indexStatus"::text IN ('PENDING', 'PROCESSING'))::int AS pending,
             count(*) FILTER (WHERE "indexStatus"::text = 'FAILED')::int AS failed FROM ${table('kb_articles')}`),
    prisma.$queryRaw<{ breaches24h: number; escalations24h: number }[]>(sql`
      SELECT count(*) FILTER (WHERE kind::text IN ('FIRST_RESPONSE_BREACHED', 'RESOLUTION_BREACHED'))::int AS "breaches24h",
             count(*) FILTER (WHERE kind::text = 'ESCALATED')::int AS "escalations24h"
      FROM ${table('sla_events')} WHERE "occurredAt" >= now() - interval '24 hours'`),
  ]);
  const [ai] = await prisma.$queryRaw<{ requests: number; failures: number; p95: number | null }[]>(sql`
    SELECT count(*)::int AS requests, count(*) FILTER (WHERE NOT success)::int AS failures,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY "latencyMs")::float8 AS p95
    FROM ${table('ai_usage')} WHERE "createdAt" >= now() - interval '1 hour'`);
  const mem = process.memoryUsage();
  return {
    status: database.ok ? 'ok' : 'degraded',
    checkedAt: new Date().toISOString(),
    process: { uptimeSeconds: Math.round(process.uptime()), node: process.version, rssMb: Math.round(mem.rss / 1048576), heapUsedMb: Math.round(mem.heapUsed / 1048576), env: config.env },
    database,
    queues: { mode: usesDurableQueue() ? 'bullmq' : 'in-process', redisConfigured: Boolean(config.redisUrl) },
    email: { smtpConfigured: Boolean(config.mail.host), ...n! },
    knowledgeBase: { indexing: kb! },
    sla: sla!,
    ai: {
      chatProviders: getChatProviders().map((p) => ({ name: p.name, model: p.model })),
      embeddingProvider: getEmbeddingProvider() ? { name: getEmbeddingProvider()!.name, model: getEmbeddingProvider()!.model } : null,
      lastHour: { requests: ai!.requests, failures: ai!.failures, p95LatencyMs: ai!.p95 === null ? null : Math.round(ai!.p95) },
    },
  };
}
