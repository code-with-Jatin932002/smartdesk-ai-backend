import { z } from 'zod';
import { TICKET_CATEGORIES, TICKET_PRIORITIES } from '../tickets/tickets.constants.js';

// ───────────── Model output contracts (validated with Zod; anything else is rejected) ─────────────

const text = (max: number) => z.string().trim().min(1).max(max);
const list = (maxItems: number, maxLen = 500) => z.array(text(maxLen)).max(maxItems);
const confidence = z.number().min(0).max(1);
const evidence = z.array(z.string().trim().min(1).max(300)).max(6);

export const prioritySignalsSchema = z.object({
  businessImpact: z.enum(['none', 'low', 'medium', 'high', 'unknown']),
  affectedUsers: z.enum(['single', 'team', 'department', 'organization', 'unknown']),
  serviceCriticality: z.enum(['low', 'medium', 'high', 'critical', 'unknown']),
  urgency: z.enum(['low', 'medium', 'high', 'unknown']),
  securityIncident: z.boolean(),
});
export type PrioritySignals = z.infer<typeof prioritySignalsSchema>;

export const triageOutputSchema = z.object({
  classification: z.object({ category: z.enum(TICKET_CATEGORIES), confidence, rationale: text(600), evidence }),
  priority: z.object({ priority: z.enum(TICKET_PRIORITIES), confidence, rationale: text(600), evidence, signals: prioritySignalsSchema }),
});
export type TriageOutput = z.infer<typeof triageOutputSchema>;

export const summaryOutputSchema = z.object({
  overview: text(1500),
  symptoms: list(10),
  troubleshootingPerformed: list(15),
  findings: list(10),
  currentStatus: text(500),
  nextSteps: list(10),
});
export type SummaryOutput = z.infer<typeof summaryOutputSchema>;

const sourceIds = z.array(z.string().trim().max(10)).max(10).default([]);

export const resolutionOutputSchema = z.object({
  analysis: text(1500),
  likelyCauses: z.array(z.object({ cause: text(300), likelihood: z.enum(['low', 'medium', 'high']), sources: sourceIds })).max(6),
  recommendedSteps: z.array(z.object({ title: text(200), detail: text(1200), sources: sourceIds })).min(1).max(12),
  missingInformation: list(10, 300),
  questionsForEmployee: list(8, 300),
  previousAttemptsSummary: text(1500),
  escalation: z.object({ recommended: z.boolean(), reason: z.string().trim().max(500).nullable() }),
  replyToEmployee: text(4000),
  confidence,
});
export type ResolutionOutput = z.infer<typeof resolutionOutputSchema>;

// ───────────── API request schemas ─────────────

export const ticketParamSchema = z.object({ ticketId: z.uuid() });
export const insightParamSchema = z.object({ ticketId: z.uuid(), insightId: z.uuid() });
export const generateSchema = z.object({ force: z.boolean().default(false) }).strict();

export const decisionSchema = z
  .object({
    action: z.enum(['accept', 'override', 'dismiss']),
    /** Required for "override": the value the human chooses instead of the suggestion. */
    value: z.union([z.enum(TICKET_CATEGORIES), z.enum(TICKET_PRIORITIES)]).optional(),
  })
  .strict()
  .refine((v) => v.action !== 'override' || v.value !== undefined, { message: 'value is required to override', path: ['value'] });

/** The agent must review (and may edit) the draft; nothing is sent without explicit approval. */
export const approveReplySchema = z
  .object({
    approve: z.literal(true, { message: 'The reply must be explicitly approved' }),
    body: z.string().trim().min(1).max(10_000),
  })
  .strict();

export type DecisionInput = z.infer<typeof decisionSchema>;
export type ApproveReplyInput = z.infer<typeof approveReplySchema>;
