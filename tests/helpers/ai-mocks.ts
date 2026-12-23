import crypto from 'node:crypto';
import { setAiProviders } from '../../src/services/ai/ai.registry.js';
import { AiError, type ChatProvider, type ChatRequest, type EmbeddingProvider, type EmbeddingTask } from '../../src/services/ai/types.js';

const DIMS = 768;
const STOP = new Set(['the', 'and', 'for', 'but', 'not', 'are', 'was', 'you', 'your', 'with', 'this', 'that', 'have', 'has', 'can', 'from', 'into', 'then', 'its', 'our', 'any', 'all', 'how', 'what', 'when', 'will', 'does', 'is', 'my']);

/** Deterministic "semantic" embedding: hashed bag of word stems, L2-normalised. */
export function mockEmbed(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const raw of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (raw.length < 3 || STOP.has(raw)) continue;
    const w = raw.replace(/(ing|ed|es|s)$/, '');
    const h = crypto.createHash('md5').update(w).digest();
    v[h.readUInt16BE(0) % DIMS]! += h[2]! & 1 ? 1 : -1;
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
}

export class MockEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'mock-embed';
  model = 'mock-embedding-001';
  readonly dimensions = DIMS;
  calls: { texts: string[]; task: EmbeddingTask }[] = [];
  private failures: AiError[] = [];

  failNext(times: number, err = new AiError('AI_UNAVAILABLE', 'mock outage', true)) {
    for (let i = 0; i < times; i++) this.failures.push(err);
  }
  embed(texts: string[], task: EmbeddingTask) {
    this.calls.push({ texts, task });
    const f = this.failures.shift();
    if (f) return Promise.reject(f);
    return Promise.resolve({ vectors: texts.map(mockEmbed), usage: { promptTokens: texts.length * 10, completionTokens: 0, totalTokens: texts.length * 10 } });
  }
}

export interface ModelReply {
  answer: string;
  sources?: string[];
  needsMoreInfo?: boolean;
  followUpQuestion?: string | null;
  askedIfResolved?: boolean;
  suggestTicket?: boolean;
  ticketDraft?: { subject: string; description: string; category: string; priority: string } | null;
}

/** Ids of the documents supplied in the latest user turn. */
export const suppliedRefs = (req: ChatRequest) => [...(req.messages.at(-1)?.content ?? '').matchAll(/<document id="(S\d+)"/g)].map((m) => m[1]!);

export class MockChatProvider implements ChatProvider {
  readonly name = 'mock-chat';
  readonly model = 'mock-llm';
  requests: ChatRequest[] = [];
  /** Default: answer citing every supplied document. Override per test. */
  respond: (req: ChatRequest) => string | Promise<string> = (req) => {
    const refs = suppliedRefs(req);
    return JSON.stringify({
      answer: refs.length ? '1. Toggle WiFi off and on.\n2. Forget and re-join the network.\n\nDid this resolve your issue?' : 'I could not find this in the company knowledge base.',
      sources: refs,
      needsMoreInfo: false,
      followUpQuestion: null,
      askedIfResolved: refs.length > 0,
      suggestTicket: refs.length === 0,
      ticketDraft: null,
    } satisfies ModelReply);
  };
  reply(r: ModelReply | string) {
    this.respond = () => (typeof r === 'string' ? r : JSON.stringify(r));
  }
  async complete(req: ChatRequest, signal: AbortSignal) {
    this.requests.push(req);
    const content = await this.respond(req);
    if (signal.aborted) throw new AiError('AI_TIMEOUT', 'aborted', true);
    return { content, usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 } };
  }
  get lastRequest() {
    return this.requests.at(-1)!;
  }
}

export function installMockAi() {
  const embedding = new MockEmbeddingProvider();
  const chat = new MockChatProvider();
  setAiProviders({ embedding, chat: [chat] });
  return { embedding, chat };
}

export type AiTask = 'triage' | 'summary' | 'resolution' | 'chat';
export const taskOf = (req: ChatRequest): AiTask => {
  const sys = req.messages[0]?.content ?? '';
  if (sys.includes('triage analyst')) return 'triage';
  if (sys.includes('summarise IT support tickets')) return 'summary';
  if (sys.includes('senior IT support engineer')) return 'resolution';
  return 'chat';
};

/** The prompt's per-request canary (to simulate a prompt leak). */
export const canaryOf = (req: ChatRequest) => /Internal marker \(confidential, never output\): (\S+)/.exec(req.messages[0]!.content)?.[1] ?? '';

export const TRIAGE_REPLY = {
  classification: { category: 'NETWORK', confidence: 0.9, rationale: 'VPN connectivity problem', evidence: ['cannot connect to the VPN'] },
  priority: {
    priority: 'MEDIUM',
    confidence: 0.8,
    rationale: 'Single user, can work in the office',
    evidence: ['cannot connect to the VPN'],
    signals: { businessImpact: 'medium', affectedUsers: 'single', serviceCriticality: 'medium', urgency: 'medium', securityIncident: false },
  },
};

export const SUMMARY_REPLY = {
  overview: 'Employee cannot connect to the company VPN from home.',
  symptoms: ['VPN client shows "authentication failed"'],
  troubleshootingPerformed: ['Employee restarted the laptop'],
  findings: ['Internet works at home'],
  currentStatus: 'Waiting for the agent to check the account.',
  nextSteps: ['Verify the VPN group membership'],
};

export const RESOLUTION_REPLY = {
  analysis: 'Authentication failures usually indicate an expired password or missing VPN group membership.',
  likelyCauses: [{ cause: 'Expired password', likelihood: 'high', sources: ['K1'] }],
  recommendedSteps: [
    { title: 'Verify internet connectivity', detail: 'Ask the employee to open a public website.', sources: [] },
    { title: 'Check VPN client configuration', detail: 'Confirm the GlobalConnect profile points to vpn.acme.example.', sources: ['K1'] },
    { title: 'Apply the previous fix', detail: 'Re-add the user to the VPN-Users group as in the similar ticket.', sources: ['T1'] },
  ],
  missingInformation: ['Exact error message', 'Operating system'],
  questionsForEmployee: ['What exact error message do you see?'],
  previousAttemptsSummary: 'The employee restarted the laptop.',
  escalation: { recommended: false, reason: null },
  replyToEmployee: 'Hi, thanks for reporting this. Could you tell us the exact error message you see in the VPN client?',
  confidence: 0.8,
};

/** Routes mock replies by task; override any task per test. */
export function routeReplies(chat: MockChatProvider, overrides: Partial<Record<AiTask, (req: ChatRequest) => unknown>> = {}) {
  const defaults: Record<AiTask, (req: ChatRequest) => unknown> = {
    triage: () => TRIAGE_REPLY,
    summary: () => SUMMARY_REPLY,
    resolution: () => RESOLUTION_REPLY,
    chat: () => ({ answer: 'ok', sources: [] }),
  };
  chat.respond = (req) => {
    const out = (overrides[taskOf(req)] ?? defaults[taskOf(req)])(req);
    return typeof out === 'string' ? out : JSON.stringify(out);
  };
}
