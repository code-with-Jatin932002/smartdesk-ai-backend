import { config } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import type { Prisma, TicketAiInsight } from '../../generated/prisma/client.js';
import type { TicketAiInsightKind, TicketCategory, TicketPriority } from '../../generated/prisma/enums.js';
import { createTaskQueue, type TaskQueue } from '../../jobs/task-queue.js';
import { getChatProviders } from '../../services/ai/ai.registry.js';
import { assertWithinBudget } from '../../services/ai/ai.service.js';
import { generateStructured } from '../../services/ai/structured.js';
import { AiError } from '../../services/ai/types.js';
import type { RequestMeta, TenantAuthContext } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import { recordAudit } from '../audit/audit.service.js';
import { detectLeak, newCanary } from '../chat/chat-prompt.js';
import { embedQuery, retrieveRelevantChunks, type RetrievedChunk } from '../kb/kb-retrieval.js';
import { normalizeSettings } from '../organizations/organization-settings.js';
import { resolveTicketScope } from '../rbac/ticket-access.policy.js';
import { loadVisibleTicket } from '../tickets/ticket-access.js';
import { addComment } from '../tickets/ticket-comments.service.js';
import { TICKET_CATEGORIES, TICKET_PRIORITIES } from '../tickets/tickets.constants.js';
import { updateTicket } from '../tickets/tickets.service.js';
import {
  PROMPT_VERSION,
  loadTicketContext,
  resolutionFingerprint,
  summaryFingerprint,
  ticketText,
  triageFingerprint,
  type TicketContext,
} from './ticket-ai.context.js';
import {
  applyPriorityRules,
  calibratedConfidence,
  claimsResolution,
  escalationRules,
  filterSources,
  involvesCommandOrAccountChange,
  stripResolutionClaims,
  verifyEvidence,
  verifySignals,
} from './ticket-ai.guards.js';
import { resolutionPrompt, summaryPrompt, triagePrompt } from './ticket-ai.prompts.js';
import { resolutionOutputSchema, summaryOutputSchema, triageOutputSchema, type ApproveReplyInput, type DecisionInput } from './ticket-ai.schemas.js';
import { findSimilarResolvedTickets, type SimilarTicket } from './ticket-similar.js';

/**
 * AI ticket intelligence. Results are SUGGESTIONS stored in ticket_ai_insights, apart from
 * ticket data. Nothing here changes a ticket: applying a suggestion goes through the normal
 * ticket workflow (updateTicket / addComment) as the human who accepted it, with all of
 * that workflow's permission checks.
 */

const BLOCKED = () => new AppError(503, 'SERVICE_UNAVAILABLE', 'The AI response was blocked by safety checks. Please try again.');

function currentModel(): string {
  const p = getChatProviders()[0];
  if (!p) throw new AppError(503, 'SERVICE_UNAVAILABLE', 'AI suggestions are not configured');
  return p.model;
}

// Concurrent requests for the same (ticket, kind, fingerprint) share one generation.
const inFlight = new Map<string, Promise<unknown>>();
function once<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const p = fn().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

async function upsertInsight(
  ctx: TicketContext,
  kind: TicketAiInsightKind,
  result: Prisma.InputJsonObject,
  fingerprint: string,
  provider: string,
  model: string,
): Promise<TicketAiInsight> {
  const data = { result, sourceFingerprint: fingerprint, promptVersion: PROMPT_VERSION, provider, model, decision: 'PENDING' as const, appliedValue: null, decidedByMembershipId: null, decidedAt: null };
  return prisma.ticketAiInsight.upsert({
    where: { ticketId_kind: { ticketId: ctx.id, kind } },
    create: { organizationId: ctx.organizationId, ticketId: ctx.id, kind, ...data },
    update: data,
  });
}

const decidedBy = { decidedBy: { select: { id: true, user: { select: { firstName: true, lastName: true } } } } } as const;
type InsightRow = Prisma.TicketAiInsightGetPayload<{ include: typeof decidedBy }>;

function toInsightDto(i: InsightRow | TicketAiInsight, stale: boolean, cached: boolean) {
  const result = { ...(i.result as Record<string, unknown>) };
  delete result.scopeKey; // internal
  const by = 'decidedBy' in i && i.decidedBy ? { membershipId: i.decidedBy.id, firstName: i.decidedBy.user.firstName, lastName: i.decidedBy.user.lastName } : null;
  return {
    id: i.id,
    kind: i.kind,
    result,
    stale,
    cached,
    decision: i.decision,
    appliedValue: i.appliedValue,
    decidedBy: by,
    decidedAt: i.decidedAt,
    provider: i.provider,
    model: i.model,
    generatedAt: i.updatedAt,
    aiGenerated: true,
  };
}

const usage = (ctx: TicketContext, membershipId: string | null, operation: 'ticket_triage' | 'ticket_summary' | 'ticket_resolution') => ({
  organizationId: ctx.organizationId,
  membershipId,
  operation,
});

// ───────────────────────── Feature 1 + 2: classification & priority ─────────────────────────

async function generateTriage(organizationId: string, ticketId: string, actor: string | null, force: boolean) {
  const ctx = await loadTicketContext(organizationId, ticketId);
  const model = currentModel();
  const fp = triageFingerprint(ctx, model);
  const existing = await prisma.ticketAiInsight.findMany({ where: { ticketId, organizationId, kind: { in: ['CLASSIFICATION', 'PRIORITY'] } } });
  if (!force && existing.length === 2 && existing.every((e) => e.sourceFingerprint === fp)) return { rows: existing, cached: true };

  return once(`${ticketId}:TRIAGE:${fp}`, async () => {
    await assertWithinBudget(organizationId);
    const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { settings: true } });
    const threshold = normalizeSettings(org.settings).ai.confidenceThreshold;
    const canary = newCanary();
    const { data, provider, model: usedModel } = await generateStructured(usage(ctx, actor, 'ticket_triage'), triagePrompt(ctx, canary), triageOutputSchema, { maxTokens: 800 });
    if (detectLeak(JSON.stringify(data), canary)) throw BLOCKED();

    const text = ticketText(ctx);
    // Classification
    const cEv = verifyEvidence(data.classification.evidence, text);
    const cConf = calibratedConfidence(data.classification.confidence, cEv.verified.length, 0);
    const classification = {
      suggestedCategory: data.classification.category,
      currentCategory: ctx.category,
      matchesCurrent: data.classification.category === ctx.category,
      humanAlreadySet: ctx.humanSetCategory,
      confidence: cConf,
      lowConfidence: cConf < threshold,
      rationale: data.classification.rationale,
      evidence: cEv.verified,
      warnings: cEv.verified.length === 0 ? ['no_verifiable_evidence'] : cEv.rejected.length ? ['unverified_evidence_removed'] : [],
    };

    // Priority: verify the claimed signals, then apply backend business rules.
    const pEv = verifyEvidence(data.priority.evidence, text);
    const { signals, warnings: signalWarnings } = verifySignals(data.priority.signals, text, ctx.category);
    const ruled = applyPriorityRules(data.priority.priority, signals);
    const pWarnings = [...signalWarnings, ...(pEv.verified.length === 0 ? ['no_verifiable_evidence'] : pEv.rejected.length ? ['unverified_evidence_removed'] : [])];
    const pConf = calibratedConfidence(data.priority.confidence, pEv.verified.length, signalWarnings.length);
    const priority = {
      suggestedPriority: ruled.priority,
      modelPriority: data.priority.priority,
      currentPriority: ctx.priority,
      matchesCurrent: ruled.priority === ctx.priority,
      humanAlreadySet: ctx.humanSetPriority,
      confidence: pConf,
      lowConfidence: pConf < threshold,
      rationale: data.priority.rationale,
      evidence: pEv.verified,
      signals,
      ruleAdjustments: ruled.adjustments,
      warnings: pWarnings,
    };

    const rows = await Promise.all([
      upsertInsight(ctx, 'CLASSIFICATION', classification, fp, provider, usedModel),
      upsertInsight(ctx, 'PRIORITY', priority, fp, provider, usedModel),
    ]);
    return { rows, cached: false };
  });
}

export async function triage(auth: TenantAuthContext, ticketId: string, force: boolean) {
  await loadVisibleTicket(auth, ticketId);
  const { rows, cached } = await generateTriage(auth.organizationId, ticketId, auth.membershipId, force);
  return rows.map((r) => toInsightDto(r, false, cached));
}

// Background auto-triage on ticket creation (suggestions only – never applied).
interface AutoTriageJob {
  organizationId: string;
  ticketId: string;
}
let autoTriageQueue: TaskQueue<AutoTriageJob> | undefined;
export function ticketAiQueue(): TaskQueue<AutoTriageJob> {
  autoTriageQueue ??= createTaskQueue<AutoTriageJob>(
    'ticket-auto-triage',
    async (job) => {
      try {
        await generateTriage(job.organizationId, job.ticketId, null, false);
      } catch (err) {
        logger.warn({ ticketId: job.ticketId, err: err instanceof Error ? err.message : err }, 'auto-triage failed (suggestions can be generated on demand)');
      }
    },
    { attempts: 1, backoffMs: 1000, concurrency: 2 },
  );
  return autoTriageQueue;
}

export async function enqueueAutoTriage(organizationId: string, ticketId: string, enabled: boolean): Promise<void> {
  if (!enabled || getChatProviders().length === 0) return;
  await ticketAiQueue().enqueue({ organizationId, ticketId });
}

// ───────────────────────── Feature 3: ticket summary ─────────────────────────

export async function summarize(auth: TenantAuthContext, ticketId: string, force: boolean) {
  await loadVisibleTicket(auth, ticketId);
  const ctx = await loadTicketContext(auth.organizationId, ticketId);
  const model = currentModel();
  const fp = summaryFingerprint(ctx, model);
  const existing = await prisma.ticketAiInsight.findFirst({ where: { ticketId, organizationId: auth.organizationId, kind: 'SUMMARY' } });
  if (!force && existing?.sourceFingerprint === fp) return toInsightDto(existing, false, true);

  const row = await once(`${ticketId}:SUMMARY:${fp}`, async () => {
    await assertWithinBudget(auth.organizationId);
    const canary = newCanary();
    const { data, provider, model: usedModel } = await generateStructured(usage(ctx, auth.membershipId, 'ticket_summary'), summaryPrompt(ctx, canary), summaryOutputSchema);
    if (detectLeak(JSON.stringify(data), canary)) throw BLOCKED();

    const resolved = ctx.status === 'RESOLVED' || ctx.status === 'CLOSED';
    const warnings: string[] = [];
    const clean = (s: string) => {
      if (resolved || !claimsResolution(s)) return s;
      warnings.push('unconfirmed_resolution_claim_removed');
      return stripResolutionClaims(s) || '—';
    };
    const result = {
      overview: clean(data.overview),
      symptoms: data.symptoms.map(clean),
      troubleshootingPerformed: data.troubleshootingPerformed,
      findings: data.findings.map(clean),
      // The authoritative status always comes from the ticket, never from the model.
      status: ctx.status,
      currentStatus: clean(data.currentStatus),
      nextSteps: data.nextSteps,
      warnings: [...new Set(warnings)],
    };
    return upsertInsight(ctx, 'SUMMARY', result, fp, provider, usedModel);
  });
  return toInsightDto(row, false, false);
}

// ───────────────────────── Phase 8: resolution assistant ─────────────────────────

const scopeKeyFor = (auth: TenantAuthContext) => (resolveTicketScope(auth, []).kind === 'all' ? 'all' : `m:${auth.membershipId}`);

async function assertResolutionEnabled(organizationId: string) {
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { settings: true } });
  if (!normalizeSettings(org.settings).ai.resolutionSuggestionsEnabled) throw AppError.forbidden('AI resolution suggestions are disabled for your organization');
}

function retrievalQuery(ctx: TicketContext): string {
  const lastRequester = [...ctx.comments].reverse().find((c) => c.author === 'Requester' && !c.isInternal);
  return [ctx.subject, ctx.description.slice(0, 1200), lastRequester?.body.slice(0, 400) ?? ''].join('\n').trim();
}

export async function resolutionAssist(auth: TenantAuthContext, ticketId: string, force: boolean) {
  await loadVisibleTicket(auth, ticketId);
  await assertResolutionEnabled(auth.organizationId);
  const ctx = await loadTicketContext(auth.organizationId, ticketId);
  const model = currentModel();
  const scopeKey = scopeKeyFor(auth);
  const fp = await resolutionFingerprint(ctx, model, scopeKey);
  const existing = await prisma.ticketAiInsight.findFirst({ where: { ticketId, organizationId: auth.organizationId, kind: 'RESOLUTION' } });
  if (!force && existing?.sourceFingerprint === fp) return toInsightDto(existing, false, true);

  const row = await once(`${ticketId}:RESOLUTION:${fp}`, async () => {
    await assertWithinBudget(auth.organizationId);

    // Evidence: org-scoped KB chunks (staff audience) + similar resolved tickets the caller may see.
    let kb: RetrievedChunk[] = [];
    let similar: SimilarTicket[] = [];
    const evidenceWarnings: string[] = [];
    try {
      const query = await embedQuery(auth, retrievalQuery(ctx));
      const [k, s] = await Promise.all([retrieveRelevantChunks(auth, '', { queryEmbedding: query, limit: 5 }), findSimilarResolvedTickets(auth, ticketId, query, { limit: 4 })]);
      kb = k.map((c, i) => ({ ...c, ref: `K${i + 1}` }));
      similar = s;
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 429) throw err;
      if (!(err instanceof AiError)) throw err;
      evidenceWarnings.push('evidence_retrieval_unavailable');
    }

    const canary = newCanary();
    const { data, provider, model: usedModel } = await generateStructured(usage(ctx, auth.membershipId, 'ticket_resolution'), resolutionPrompt(ctx, kb, similar, canary), resolutionOutputSchema, {
      maxTokens: Math.max(config.ai.chatMaxTokens, 1800),
    });
    if (detectLeak(JSON.stringify(data), canary)) throw BLOCKED();

    // Source validation: only ids that were supplied survive; map them to real references.
    const allowed = new Set([...kb.map((c) => c.ref), ...similar.map((t) => t.ref)]);
    const sourceRef = (id: string) => {
      const k = kb.find((c) => c.ref === id);
      if (k) return { id, type: 'kb_article' as const, articleId: k.articleId, title: k.title };
      const t = similar.find((s) => s.ref === id)!;
      return { id, type: 'ticket' as const, ticketId: t.ticketId, ticketNumber: t.ticketNumber, title: t.subject };
    };
    let droppedSources = 0;
    const cite = (ids: string[]) => {
      const ok = filterSources(ids, allowed);
      droppedSources += ids.length - ok.length;
      return ok;
    };

    const resolved = ctx.status === 'RESOLVED' || ctx.status === 'CLOSED';
    const warnings = [...evidenceWarnings];
    let reply = data.replyToEmployee;
    if (!resolved && claimsResolution(reply)) {
      reply = stripResolutionClaims(reply);
      warnings.push('unconfirmed_resolution_claim_removed');
    }
    if (detectLeak(reply, canary)) throw BLOCKED();

    const steps = data.recommendedSteps.map((s) => {
      const sources = cite(s.sources);
      return { title: s.title, detail: s.detail, sources, evidenceBased: sources.length > 0, requiresAgentVerification: involvesCommandOrAccountChange(`${s.title} ${s.detail}`) };
    });
    const causes = data.likelyCauses.map((c) => ({ ...c, sources: cite(c.sources) }));
    if (droppedSources > 0) warnings.push('unknown_sources_removed');
    if (kb.length === 0 && similar.length === 0) warnings.push('no_internal_evidence');

    const ruleReasons = escalationRules(ctx);
    const usedIds = new Set([...steps.flatMap((s) => s.sources), ...causes.flatMap((c) => c.sources)]);
    const result = {
      scopeKey, // internal: cached result only reused for callers with the same visibility
      analysis: data.analysis,
      likelyCauses: causes,
      recommendedSteps: steps,
      missingInformation: data.missingInformation,
      questionsForEmployee: data.questionsForEmployee,
      previousAttemptsSummary: data.previousAttemptsSummary,
      escalation: {
        recommended: data.escalation.recommended || ruleReasons.length > 0,
        reason: [data.escalation.reason, ...ruleReasons].filter(Boolean).join('; ') || null,
        ruleTriggers: ruleReasons,
      },
      replyDraft: { body: reply || 'Thank you for the details. We are looking into this and will update you shortly.', requiresAgentApproval: true },
      sources: [...usedIds].map(sourceRef),
      evidence: { knowledgeBaseArticles: kb.length, similarTickets: similar.length },
      grounded: usedIds.size > 0,
      confidence: calibratedConfidence(data.confidence, usedIds.size, 0),
      status: ctx.status,
      warnings: [...new Set(warnings)],
    };
    return upsertInsight(ctx, 'RESOLUTION', result, fp, provider, usedModel);
  });
  return toInsightDto(row, false, false);
}

export async function similarTickets(auth: TenantAuthContext, ticketId: string) {
  await loadVisibleTicket(auth, ticketId);
  await assertResolutionEnabled(auth.organizationId);
  const ctx = await loadTicketContext(auth.organizationId, ticketId);
  const query = await embedQuery(auth, retrievalQuery(ctx));
  const list = await findSimilarResolvedTickets(auth, ticketId, query, { limit: 5 });
  return list.map(({ ref: _ref, ...t }) => t);
}

// ───────────────────────── Reading cached insights ─────────────────────────

export async function listInsights(auth: TenantAuthContext, ticketId: string) {
  await loadVisibleTicket(auth, ticketId);
  const rows = await prisma.ticketAiInsight.findMany({ where: { ticketId, organizationId: auth.organizationId }, include: decidedBy, orderBy: { kind: 'asc' } });
  if (rows.length === 0) return [];
  const ctx = await loadTicketContext(auth.organizationId, ticketId);
  const model = getChatProviders()[0]?.model ?? '';
  const scopeKey = scopeKeyFor(auth);
  const out = [];
  for (const r of rows) {
    if (r.kind === 'RESOLUTION' && (r.result as { scopeKey?: string }).scopeKey !== scopeKey) continue; // generated with other visibility
    const fp =
      r.kind === 'SUMMARY' ? summaryFingerprint(ctx, model) : r.kind === 'RESOLUTION' ? await resolutionFingerprint(ctx, model, scopeKey) : triageFingerprint(ctx, model);
    out.push(toInsightDto(r, fp !== r.sourceFingerprint, true));
  }
  return out;
}

// ───────────────────────── Human decisions ─────────────────────────

const AUDIT_FOR = { accept: 'ticket.ai_suggestion_accepted', override: 'ticket.ai_suggestion_overridden', dismiss: 'ticket.ai_suggestion_dismissed' } as const;
const DECISION_FOR = { accept: 'ACCEPTED', override: 'OVERRIDDEN', dismiss: 'DISMISSED' } as const;

/**
 * Accept / override / dismiss a classification or priority suggestion.
 * Applying a value is done by updateTicket AS THIS USER, so the normal rules apply
 * (e.g. agents may only change tickets assigned to them; employees can never set priority).
 */
export async function decide(auth: TenantAuthContext, ticketId: string, insightId: string, input: DecisionInput, meta: RequestMeta) {
  await loadVisibleTicket(auth, ticketId);
  const insight = await prisma.ticketAiInsight.findFirst({ where: { id: insightId, ticketId, organizationId: auth.organizationId } });
  if (!insight) throw AppError.notFound('Suggestion not found');
  if (insight.decision !== 'PENDING') throw AppError.conflict(`This suggestion was already ${insight.decision.toLowerCase()}`);

  let value: string | null = null;
  let field: 'category' | 'priority' | null = null;
  if (input.action !== 'dismiss') {
    if (insight.kind !== 'CLASSIFICATION' && insight.kind !== 'PRIORITY') throw AppError.badRequest('Only classification and priority suggestions can be applied');
    field = insight.kind === 'CLASSIFICATION' ? 'category' : 'priority';
    const ctx = await loadTicketContext(auth.organizationId, ticketId);
    if (triageFingerprint(ctx, getChatProviders()[0]?.model ?? '') !== insight.sourceFingerprint) {
      throw AppError.conflict('The ticket changed since this suggestion was generated. Regenerate it before applying.');
    }
    const r = insight.result as { suggestedCategory?: TicketCategory; suggestedPriority?: TicketPriority };
    const suggested = field === 'category' ? r.suggestedCategory! : r.suggestedPriority!;
    if (input.action === 'accept') value = suggested;
    else {
      const allowed: readonly string[] = field === 'category' ? TICKET_CATEGORIES : TICKET_PRIORITIES;
      if (!input.value || !allowed.includes(input.value)) throw AppError.badRequest(`value must be a valid ${field}`);
      if (input.value === suggested) throw AppError.badRequest('The value equals the suggestion – use "accept" instead');
      value = input.value;
    }
  }

  // Claim the decision first so concurrent decisions cannot both apply.
  const claimed = await prisma.ticketAiInsight.updateMany({
    where: { id: insightId, decision: 'PENDING' },
    data: { decision: DECISION_FOR[input.action], appliedValue: value, decidedByMembershipId: auth.membershipId, decidedAt: new Date() },
  });
  if (claimed.count === 0) throw AppError.conflict('This suggestion was already decided');

  try {
    if (field && value) {
      const ticket = await prisma.ticket.findFirstOrThrow({ where: { id: ticketId, organizationId: auth.organizationId }, select: { category: true, priority: true } });
      if (ticket[field] !== value) await updateTicket(auth, ticketId, field === 'category' ? { category: value as TicketCategory } : { priority: value as TicketPriority }, meta);
    }
  } catch (err) {
    await prisma.ticketAiInsight.updateMany({ where: { id: insightId }, data: { decision: 'PENDING', appliedValue: null, decidedByMembershipId: null, decidedAt: null } });
    throw err;
  }

  await recordAudit(prisma, {
    action: AUDIT_FOR[input.action],
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    targetType: 'ticket',
    targetId: ticketId,
    metadata: { insightId, kind: insight.kind, ...(value ? { value } : {}) },
    meta,
  });
  const row = await prisma.ticketAiInsight.findUniqueOrThrow({ where: { id: insightId }, include: decidedBy });
  return toInsightDto(row, false, true);
}

/**
 * The agent reviews/edits the AI draft and explicitly approves it; it is then posted as a
 * normal public comment by the agent (with all comment rules). The AI never sends anything.
 */
export async function approveReply(auth: TenantAuthContext, ticketId: string, input: ApproveReplyInput, meta: RequestMeta) {
  await loadVisibleTicket(auth, ticketId);
  const insight = await prisma.ticketAiInsight.findFirst({ where: { ticketId, organizationId: auth.organizationId, kind: 'RESOLUTION' } });
  if (!insight) throw AppError.notFound('Generate resolution suggestions first');
  if ((insight.result as { scopeKey?: string }).scopeKey !== scopeKeyFor(auth)) throw AppError.notFound('Generate resolution suggestions first');
  if (insight.decision === 'ACCEPTED' || insight.decision === 'OVERRIDDEN') throw AppError.conflict('This draft was already sent. Generate new suggestions for another reply.');

  const draft = (insight.result as { replyDraft?: { body?: string } }).replyDraft?.body ?? '';
  const edited = input.body.trim() !== draft.trim();
  const comment = await addComment(auth, ticketId, { body: input.body, isInternal: false });

  await prisma.ticketAiInsight.update({
    where: { id: insight.id },
    data: { decision: edited ? 'OVERRIDDEN' : 'ACCEPTED', appliedValue: edited ? 'reply_edited' : 'reply_sent', decidedByMembershipId: auth.membershipId, decidedAt: new Date() },
  });
  await recordAudit(prisma, {
    action: 'ticket.ai_reply_approved',
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    targetType: 'ticket',
    targetId: ticketId,
    metadata: { insightId: insight.id, edited },
    meta,
  });
  return { comment, edited };
}
