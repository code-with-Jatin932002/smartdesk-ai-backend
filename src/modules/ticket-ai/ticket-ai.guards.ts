import type { TicketCategory, TicketPriority } from '../../generated/prisma/enums.js';
import { TICKET_PRIORITIES } from '../tickets/tickets.constants.js';
import type { PrioritySignals } from './ticket-ai.schemas.js';

/**
 * Deterministic safeguards applied to every AI output BEFORE it is stored or shown.
 * The model proposes; these rules (and ultimately a human) decide.
 */

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[\u2018\u2019\u201C\u201D"'`]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,;:!?-]+|[\s.,;:!?-]+$/g, '')
    .trim();

/** Keeps only evidence quotes that literally occur in the ticket (anti-hallucination). */
export function verifyEvidence(quotes: string[], sourceText: string): { verified: string[]; rejected: string[] } {
  const haystack = norm(sourceText);
  const verified: string[] = [];
  const rejected: string[] = [];
  for (const q of quotes) {
    const n = norm(q);
    (n.length >= 3 && haystack.includes(n) ? verified : rejected).push(q);
  }
  return { verified, rejected };
}

const ORG_WIDE = /\b(everyone|everybody|all (users|staff|employees|of us|offices?)|whole (company|office|organi[sz]ation|building|floor|team)|entire (company|office|organi[sz]ation|building|floor)|company[- ]wide|organi[sz]ation[- ]wide|nobody|no one|all departments)\b/i;
const MULTI_USER = /\b(we|our team|colleagues|several|multiple|many|users|team|department|others|everyone|everybody|nobody|no one)\b/i;
const SECURITY = /\b(phish\w*|malware|virus|ransom\w*|breach\w*|hack\w*|compromis\w*|suspicious|stolen|lost (my )?(laptop|phone|device|badge)|data leak|leaked|unauthori[sz]ed|scam|spoof\w*|credential)/i;

/** Signals the model claims must be supported by the ticket text, otherwise they are downgraded. */
export function verifySignals(signals: PrioritySignals, text: string, category: TicketCategory): { signals: PrioritySignals; warnings: string[] } {
  const out = { ...signals };
  const warnings: string[] = [];
  if (out.affectedUsers === 'organization' && !ORG_WIDE.test(text)) {
    out.affectedUsers = MULTI_USER.test(text) ? 'team' : 'unknown';
    warnings.push('unsupported_org_wide_impact');
  } else if ((out.affectedUsers === 'team' || out.affectedUsers === 'department') && !MULTI_USER.test(text)) {
    out.affectedUsers = 'unknown';
    warnings.push('unsupported_multi_user_impact');
  }
  if (out.securityIncident && !SECURITY.test(text) && category !== 'SECURITY') {
    out.securityIncident = false;
    warnings.push('unsupported_security_incident');
  }
  return { signals: out, warnings };
}

const rank = (p: TicketPriority) => TICKET_PRIORITIES.indexOf(p);
const atLeast = (p: TicketPriority, floor: TicketPriority) => (rank(p) < rank(floor) ? floor : p);

/**
 * Backend business rules for priority. Returns the validated suggestion and an explanation
 * for every adjustment, so reviewers can see why it differs from the raw model output.
 */
export function applyPriorityRules(suggested: TicketPriority, s: PrioritySignals): { priority: TicketPriority; adjustments: string[] } {
  let p = suggested;
  const adjustments: string[] = [];
  const set = (next: TicketPriority, why: string) => {
    if (next !== p) {
      adjustments.push(`${p} -> ${next}: ${why}`);
      p = next;
    }
  };
  if (s.securityIncident) set(atLeast(p, 'HIGH'), 'security incidents are at least HIGH');
  if (s.affectedUsers === 'organization') set(atLeast(p, 'HIGH'), 'organization-wide impact is at least HIGH');
  if (p === 'CRITICAL' && !s.securityIncident && s.affectedUsers !== 'organization' && s.serviceCriticality !== 'critical') {
    set('HIGH', 'CRITICAL requires organization-wide impact, a critical service or a security incident');
  }
  if (p === 'HIGH' && s.affectedUsers === 'single' && s.businessImpact !== 'high' && s.urgency !== 'high' && !s.securityIncident && s.serviceCriticality !== 'critical' && s.serviceCriticality !== 'high') {
    set('MEDIUM', 'single-user issues without high impact or urgency are at most MEDIUM');
  }
  return { priority: p, adjustments };
}

/** Confidence is capped when the model could not back its claim with ticket text. */
export function calibratedConfidence(confidence: number, verifiedEvidence: number, warnings: number): number {
  let c = confidence;
  if (verifiedEvidence === 0) c = Math.min(c, 0.3);
  if (warnings > 0) c = Math.min(c, 0.6);
  return Math.round(c * 100) / 100;
}

const RESOLUTION_CLAIM = /\b(has|have|had|is|are|was|were|been|now)\s+(now\s+|been\s+|successfully\s+|fully\s+)*(resolved|fixed|solved|restored)\b/i;
/** "Once this is resolved…", "If it is fixed…" are not claims. */
const CONDITIONAL = /\b(if|once|when|whether|until|unless|after|as soon as)\b/i;
const isClaim = (sentence: string) => RESOLUTION_CLAIM.test(sentence) && !CONDITIONAL.test(sentence);
const sentencesOf = (line: string) => line.split(/(?<=[.!?])\s+/);

/** True if the text asserts the problem is resolved. */
export const claimsResolution = (text: string) => text.split('\n').some((line) => sentencesOf(line).some(isClaim));

/** Removes sentences that claim the issue is resolved (only allowed once a human confirmed it). */
export function stripResolutionClaims(text: string): string {
  return text
    .split('\n')
    .map((line) => sentencesOf(line).filter((x) => !isClaim(x)).join(' '))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const COMMAND = /(`[^`]+`|\b(sudo|rm\s+-\w+|del\s+\/|format\s+[a-z]:|net\s+user|net\s+localgroup|reg\s+(add|delete)|powershell|Set-AD\w+|Remove-\w+|Disable-\w+|chmod|chown|diskpart|bcdedit|shutdown|ipconfig|netsh|gpupdate|sfc\s+\/|dism)\b)/i;

/** Steps that involve commands or account changes must be performed and verified by the agent. */
export const involvesCommandOrAccountChange = (text: string) =>
  COMMAND.test(text) || /\b(reset (the |their |his |her )?password|unlock (the )?account|disable (the )?account|grant (admin|access)|add (them|the user) to)\b/i.test(text);

/** Only source ids that were actually supplied to the model survive. */
export function filterSources(ids: string[], allowed: ReadonlySet<string>): string[] {
  return [...new Set(ids.map((i) => i.trim().toUpperCase()).filter((i) => allowed.has(i)))];
}

/** Deterministic escalation triggers added on top of the model's recommendation. */
export function escalationRules(ctx: { reopenCount: number; slaBreached: boolean; priority: TicketPriority; assigned: boolean }): string[] {
  const reasons: string[] = [];
  if (ctx.reopenCount >= 2) reasons.push(`Ticket was reopened ${ctx.reopenCount} times`);
  if (ctx.slaBreached) reasons.push('Resolution SLA is breached');
  if (ctx.priority === 'CRITICAL' && !ctx.assigned) reasons.push('CRITICAL ticket has no assignee');
  return reasons;
}
