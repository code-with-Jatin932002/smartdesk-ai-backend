/**
 * Provider-agnostic AI contracts. Business code depends only on these interfaces;
 * concrete providers (Gemini, Groq, test mocks) are plugged in by ai.registry.
 */

export type EmbeddingTask = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface EmbeddingResult {
  vectors: number[][];
  usage: TokenUsage;
}

export interface EmbeddingProvider {
  readonly name: string;
  readonly model: string;
  readonly dimensions: number;
  embed(texts: string[], task: EmbeddingTask, signal: AbortSignal): Promise<EmbeddingResult>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  maxTokens: number;
  temperature: number;
  /** Ask the provider for a single JSON object as output. */
  json: boolean;
}

export interface ChatResult {
  content: string;
  usage: TokenUsage;
}

export interface ChatProvider {
  readonly name: string;
  readonly model: string;
  complete(req: ChatRequest, signal: AbortSignal): Promise<ChatResult>;
}

export type AiErrorCode = 'AI_NOT_CONFIGURED' | 'AI_TIMEOUT' | 'AI_RATE_LIMITED' | 'AI_UNAVAILABLE' | 'AI_BAD_RESPONSE' | 'AI_REJECTED';

/**
 * Provider failure. `message` is for logs only and never contains request bodies or keys;
 * API clients get a generic message.
 */
export class AiError extends Error {
  constructor(
    public readonly code: AiErrorCode,
    message: string,
    public readonly retryable: boolean,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'AiError';
  }
}

export const emptyUsage = (): TokenUsage => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });

/** Rough token estimate (~4 chars/token) for providers that do not report usage. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);
