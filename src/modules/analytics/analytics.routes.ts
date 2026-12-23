import { Router, type Request, type Response } from 'express';
import { prisma } from '../../config/prisma.js';
import { authenticate, requireOrganization, requirePermission } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { sendSuccess } from '../../utils/api-response.js';
import { getRequestMeta, getTenantAuth } from '../../utils/request.js';
import { recordAudit } from '../audit/audit.service.js';
import { toCsv } from './analytics.csv.js';
import {
  pagedRangeQuerySchema,
  rangeQuerySchema,
  reportParamSchema,
  reportQuerySchema,
  type PagedRangeQuery,
  type RangeQuery,
  type ReportQuery,
  type ReportType,
} from './analytics.schemas.js';
import * as svc from './analytics.service.js';

/**
 * Organization analytics. Organization = the caller's authenticated membership (no org id is
 * accepted from the client). Org-wide data requires `analytics:read` (IT Admin); agents get
 * their own numbers from /analytics/me.
 */
export const analyticsRouter = Router();
analyticsRouter.use(authenticate, requireOrganization);

const range = validate({ query: rangeQuerySchema });
const paged = validate({ query: pagedRangeQuerySchema });
const q = <X>(req: Request) => req.query as unknown as X;
const admin = requirePermission('analytics:read');

analyticsRouter.get('/me', requirePermission('tickets:read:assigned'), range, async (req: Request, res: Response) => {
  sendSuccess(res, await svc.myStats(getTenantAuth(req), q<RangeQuery>(req)));
});
analyticsRouter.get('/overview', admin, range, async (req: Request, res: Response) => {
  sendSuccess(res, await svc.overview(getTenantAuth(req), q<RangeQuery>(req)));
});
analyticsRouter.get('/trends', admin, range, async (req: Request, res: Response) => {
  sendSuccess(res, await svc.trends(getTenantAuth(req), q<RangeQuery>(req)));
});
analyticsRouter.get('/distribution', admin, range, async (req: Request, res: Response) => {
  sendSuccess(res, await svc.distribution(getTenantAuth(req), q<RangeQuery>(req)));
});
analyticsRouter.get('/agents', admin, paged, async (req: Request, res: Response) => {
  const { items, meta, range: r } = await svc.agentPerformance(getTenantAuth(req), q<PagedRangeQuery>(req));
  sendSuccess(res, items, 200, { pagination: meta, range: r });
});
analyticsRouter.get('/sla', admin, range, async (req: Request, res: Response) => {
  sendSuccess(res, await svc.slaReport(getTenantAuth(req), q<RangeQuery>(req)));
});
analyticsRouter.get('/ai-usage', admin, range, async (req: Request, res: Response) => {
  sendSuccess(res, await svc.aiUsage(getTenantAuth(req), q<RangeQuery>(req)));
});

const CSV_MAX_ROWS = 10_000;

async function reportRows(req: Request, type: ReportType, query: ReportQuery, csv: boolean) {
  const auth = getTenantAuth(req);
  switch (type) {
    case 'tickets':
      return svc.ticketReport(auth, query, csv ? CSV_MAX_ROWS : undefined);
    case 'agents': {
      const r = await svc.agentPerformance(auth, csv ? { ...query, page: 1, limit: 100 } : query);
      if (csv && r.meta.totalPages > 1) {
        for (let page = 2; page <= Math.min(r.meta.totalPages, 50); page++) r.items.push(...(await svc.agentPerformance(auth, { ...query, page, limit: 100 })).items);
      }
      return r;
    }
    case 'sla': {
      const r = await svc.slaReport(auth, query);
      return { range: r.range, items: r.byPriority, summary: { events: r.events, openTickets: r.openTickets } };
    }
    case 'categories': {
      const r = await svc.distribution(auth, query);
      return { range: r.range, items: r.byCategory };
    }
    case 'ai-usage': {
      const r = await svc.aiUsage(auth, query);
      return { range: r.range, items: r.byOperation, summary: { totals: r.totals, chatbot: r.chatbot, ticketAi: r.ticketAi } };
    }
  }
}

analyticsRouter.get('/reports/:type', admin, validate({ params: reportParamSchema, query: reportQuerySchema }), async (req: Request, res: Response) => {
  const type = (req.params as { type: ReportType }).type;
  const query = q<ReportQuery>(req);
  const csv = query.format === 'csv';
  const result = await reportRows(req, type, query, csv);
  if (!csv) {
    const { items, ...rest } = result;
    const { meta, ...other } = rest as { meta?: Record<string, unknown> };
    sendSuccess(res, items, 200, { ...(meta ? { pagination: meta } : {}), ...other });
    return;
  }
  const auth = getTenantAuth(req);
  await recordAudit(prisma, {
    action: 'analytics.report_exported',
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    targetType: 'report',
    targetId: type,
    metadata: { from: result.range.from, to: result.range.to, rows: result.items.length },
    meta: getRequestMeta(req),
  });
  const day = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="smartdesk-${type}-report-${day}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(toCsv(result.items));
});
