import { postJson } from './http.js';
import { AiError, type ChatProvider, type ChatRequest } from './types.js';

const URL = 'https://api.groq.com/openai/v1/chat/completions';

export function createGroqChatProvider(apiKey: string, model: string): ChatProvider {
  return {
    name: 'groq',
    model,
    async complete(req: ChatRequest, signal: AbortSignal) {
      const body = {
        model,
        messages: req.messages,
        temperature: req.temperature,
        max_completion_tokens: req.maxTokens,
        ...(req.json ? { response_format: { type: 'json_object' } } : {}),
      };
      const json = (await postJson(URL, { authorization: `Bearer ${apiKey}` }, body, signal, 'groq')) as {
        choices?: { message?: { content?: string | null }; finish_reason?: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const choice = json.choices?.[0];
      const content = choice?.message?.content ?? '';
      if (!content) throw new AiError('AI_BAD_RESPONSE', `groq: empty completion (${choice?.finish_reason ?? 'no choice'})`, true);
      const u = json.usage ?? {};
      return {
        content,
        usage: {
          promptTokens: u.prompt_tokens ?? 0,
          completionTokens: u.completion_tokens ?? 0,
          totalTokens: u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0),
        },
      };
    },
  };
}
