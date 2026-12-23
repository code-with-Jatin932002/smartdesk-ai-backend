import { config } from '../../config/index.js';
import { createGeminiChatProvider, createGeminiEmbeddingProvider } from './gemini.provider.js';
import { createGroqChatProvider } from './groq.provider.js';
import type { ChatProvider, EmbeddingProvider } from './types.js';

/**
 * Builds providers from server-side configuration only (keys never leave the backend).
 * Tests replace them via setAiProviders() — real providers are never constructed in tests.
 */
let embeddingProvider: EmbeddingProvider | null | undefined;
let chatProviders: ChatProvider[] | undefined;

function buildEmbedding(): EmbeddingProvider | null {
  const { geminiApiKey, embeddingModel, embeddingDimensions } = config.ai;
  return geminiApiKey ? createGeminiEmbeddingProvider(geminiApiKey, embeddingModel, embeddingDimensions) : null;
}

function buildChat(): ChatProvider[] {
  const { groqApiKey, groqModel, geminiApiKey, geminiModel } = config.ai;
  const list: ChatProvider[] = [];
  if (groqApiKey) list.push(createGroqChatProvider(groqApiKey, groqModel)); // primary
  if (geminiApiKey && geminiModel) list.push(createGeminiChatProvider(geminiApiKey, geminiModel)); // fallback
  return list;
}

export function getEmbeddingProvider(): EmbeddingProvider | null {
  if (embeddingProvider === undefined) embeddingProvider = buildEmbedding();
  return embeddingProvider;
}

export function getChatProviders(): ChatProvider[] {
  chatProviders ??= buildChat();
  return chatProviders;
}

/** Test seam: inject mock providers (pass undefined to rebuild from config). */
export function setAiProviders(p: { embedding?: EmbeddingProvider | null; chat?: ChatProvider[] }): void {
  if ('embedding' in p) embeddingProvider = p.embedding;
  if ('chat' in p) chatProviders = p.chat;
}

/** Safe status for admins: what is configured, never the keys. */
export function aiStatus() {
  const e = getEmbeddingProvider();
  const c = getChatProviders();
  return {
    embeddings: e ? { provider: e.name, model: e.model, dimensions: e.dimensions } : null,
    chat: c.map((p) => ({ provider: p.name, model: p.model })),
  };
}
