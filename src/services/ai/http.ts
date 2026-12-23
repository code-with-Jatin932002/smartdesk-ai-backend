import { AiError } from './types.js';

/**
 * POST JSON to a provider. Maps transport/HTTP failures to AiError without ever
 * including the request (which may carry documents) or credentials in the message.
 */
export async function postJson(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal, provider: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    });
  } catch (err) {
    if (signal.aborted) throw new AiError('AI_TIMEOUT', `${provider}: request timed out`, true);
    throw new AiError('AI_UNAVAILABLE', `${provider}: network error (${(err as Error).name})`, true);
  }

  if (!res.ok) {
    // Drain the body (bounded) so the socket is released; it is not logged.
    await res.text().catch(() => undefined);
    const retryAfter = Number(res.headers.get('retry-after'));
    const retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined;
    if (res.status === 429) throw new AiError('AI_RATE_LIMITED', `${provider}: rate limited (429)`, true, retryAfterMs);
    if (res.status >= 500 || res.status === 408) throw new AiError('AI_UNAVAILABLE', `${provider}: upstream error (${res.status})`, true, retryAfterMs);
    if (res.status === 401 || res.status === 403) throw new AiError('AI_NOT_CONFIGURED', `${provider}: credentials rejected (${res.status})`, false);
    throw new AiError('AI_REJECTED', `${provider}: request rejected (${res.status})`, false);
  }

  try {
    return await res.json();
  } catch {
    throw new AiError('AI_BAD_RESPONSE', `${provider}: invalid JSON response`, true);
  }
}
