import { postJson } from './http.js';
import { AiError, estimateTokens, type ChatProvider, type ChatRequest, type EmbeddingProvider, type EmbeddingTask } from './types.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
/** Gemini batchEmbedContents accepts at most 100 inputs per call. */
const MAX_BATCH = 100;

/** The key is sent in a header (never in the URL, which could end up in logs). */
const authHeaders = (apiKey: string) => ({ 'x-goog-api-key': apiKey });

function l2normalize(v: number[]): number[] {
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return norm > 0 ? v.map((x) => x / norm) : v;
}

export function createGeminiEmbeddingProvider(apiKey: string, model: string, dimensions: number): EmbeddingProvider {
  const modelPath = model.startsWith('models/') ? model : `models/${model}`;
  return {
    name: 'gemini',
    model,
    dimensions,
    async embed(texts: string[], task: EmbeddingTask, signal: AbortSignal) {
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += MAX_BATCH) {
        const batch = texts.slice(i, i + MAX_BATCH);
        const body = {
          requests: batch.map((text) => ({ model: modelPath, content: { parts: [{ text }] }, taskType: task, outputDimensionality: dimensions })),
        };
        const json = (await postJson(`${BASE}/${modelPath}:batchEmbedContents`, authHeaders(apiKey), body, signal, 'gemini')) as {
          embeddings?: { values?: unknown }[];
        };
        const embeddings = json.embeddings ?? [];
        if (embeddings.length !== batch.length) throw new AiError('AI_BAD_RESPONSE', 'gemini: embedding count mismatch', true);
        for (const e of embeddings) {
          const values = e.values;
          if (!Array.isArray(values) || values.length !== dimensions || !values.every((x) => typeof x === 'number' && Number.isFinite(x))) {
            throw new AiError('AI_BAD_RESPONSE', 'gemini: unexpected embedding shape', false);
          }
          // Truncated (MRL) Gemini embeddings must be re-normalised for cosine/dot similarity.
          vectors.push(l2normalize(values as number[]));
        }
      }
      // The embeddings API does not report token usage; estimate it for cost tracking.
      const promptTokens = texts.reduce((s, t) => s + estimateTokens(t), 0);
      return { vectors, usage: { promptTokens, completionTokens: 0, totalTokens: promptTokens } };
    },
  };
}

/** Optional chat fallback when Groq is unavailable (GEMINI_MODEL must be set). */
export function createGeminiChatProvider(apiKey: string, model: string): ChatProvider {
  const modelPath = model.startsWith('models/') ? model : `models/${model}`;
  return {
    name: 'gemini',
    model,
    async complete(req: ChatRequest, signal: AbortSignal) {
      const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
      const body = {
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: req.messages
          .filter((m) => m.role !== 'system')
          .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        generationConfig: {
          temperature: req.temperature,
          maxOutputTokens: req.maxTokens,
          ...(req.json ? { responseMimeType: 'application/json' } : {}),
        },
      };
      const json = (await postJson(`${BASE}/${modelPath}:generateContent`, authHeaders(apiKey), body, signal, 'gemini')) as {
        candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
      };
      const candidate = json.candidates?.[0];
      const content = candidate?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      if (!content) throw new AiError('AI_BAD_RESPONSE', `gemini: empty completion (${candidate?.finishReason ?? 'no candidate'})`, true);
      const u = json.usageMetadata ?? {};
      return {
        content,
        usage: {
          promptTokens: u.promptTokenCount ?? 0,
          completionTokens: u.candidatesTokenCount ?? 0,
          totalTokens: u.totalTokenCount ?? (u.promptTokenCount ?? 0) + (u.candidatesTokenCount ?? 0),
        },
      };
    },
  };
}
