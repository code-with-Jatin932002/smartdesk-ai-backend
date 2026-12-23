import { prisma } from '../config/prisma.js';

/**
 * Models that carry organizationId and must ALWAYS be filtered by the caller's tenant.
 * Add every new tenant-owned model here (Ticket, Employee, KnowledgeArticle, Conversation, ...).
 */
export const TENANT_MODELS = new Set<string>([
  'Membership',
  'Team',
  'TeamMember',
  'Invitation',
  'AuditLog',
  'Ticket',
  'TicketComment',
  'TicketAttachment',
  'TicketActivity',
  'KbCategory',
  'KbArticle',
  'KbChunk',
  'Conversation',
  'ConversationMessage',
  'AiUsage',
  'TicketAiInsight',
  'TicketEmbedding',
  'Notification',
  'SlaEvent',
]);

const WHERE_OPS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'delete',
  'deleteMany',
]);

type Args = Record<string, unknown> & {
  where?: Record<string, unknown>;
  data?: unknown;
  create?: Record<string, unknown>;
};

function withOrg(data: unknown, organizationId: string): Record<string, unknown> {
  const record = (data ?? {}) as Record<string, unknown>;
  if ('organization' in record) {
    throw new Error('Tenant-scoped creates must use organizationId (set automatically), not the organization relation');
  }
  return { ...record, organizationId };
}

/** Pure function so it can be unit-tested: injects the tenant filter into Prisma query args. */
export function scopeArgs(operation: string, rawArgs: unknown, organizationId: string): Args {
  const args = { ...((rawArgs ?? {}) as Args) };
  if (WHERE_OPS.has(operation)) {
    args.where = { ...(args.where ?? {}), organizationId };
  }
  if (operation === 'create') {
    args.data = withOrg(args.data, organizationId);
  }
  if (operation === 'createMany' || operation === 'createManyAndReturn') {
    args.data = Array.isArray(args.data)
      ? args.data.map((d) => withOrg(d, organizationId))
      : withOrg(args.data, organizationId);
  }
  if (operation === 'upsert') {
    args.where = { ...(args.where ?? {}), organizationId };
    args.create = withOrg(args.create, organizationId);
  }
  return args;
}

/**
 * Prisma client bound to one organization. Every query on a tenant model is forced to
 * `organizationId = <authenticated org>`; any organizationId the caller passes is overwritten.
 * A record in another tenant therefore behaves exactly like a missing record (-> 404).
 *
 * The organizationId must come from req.auth (see getAuth), never from client input.
 * Note: $queryRaw / $executeRaw are NOT scoped – avoid them for tenant data or filter manually.
 */
export function tenantDb(organizationId: string) {
  if (!organizationId) throw new Error('tenantDb requires an organizationId');
  return prisma.$extends({
    name: 'tenant-isolation',
    query: {
      $allModels: {
        $allOperations({ model, operation, args, query }) {
          if (!TENANT_MODELS.has(model)) return query(args);
          return query(scopeArgs(operation, args, organizationId));
        },
      },
    },
  });
}

export type TenantDb = ReturnType<typeof tenantDb>;
