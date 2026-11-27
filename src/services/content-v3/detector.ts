/**
 * 13.8 ("Content v3: changes to apply", 23 Nov 2026): log the Originality.ai score of every v3
 * article as a monitored number. Nothing is promised in marketing, nothing blocks, nothing is
 * shown to users.
 *
 * Placeholder until a key exists (decision 27 Nov): with ORIGINALITY_API_KEY unset, the article
 * carries detector.status "skipped_no_key" and no request is made. With a key, the article handler
 * scans the final text AFTER answering the request (fire and forget, 20 s timeout) and logs the
 * score with the run id.
 *
 * NOT VERIFIED against the live API (no key on 27 Nov): the endpoint, the JSON body and the score's
 * place in the answer come from Originality.ai's v1 description (POST /api/v1/scan/ai, header
 * X-OAI-API-KEY, body { content }). ORIGINALITY_API_URL overrides the endpoint; the score is read
 * from the first of several known places, and an answer without one is logged as "no_score".
 */
export const ORIGINALITY_DEFAULT_URL = 'https://api.originality.ai/api/v1/scan/ai';

export function detectorConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.ORIGINALITY_API_KEY?.trim();
}

export interface DetectorResult {
  provider: 'originality';
  status: 'ok' | 'skipped_no_key' | 'no_score' | 'error';
  /** The AI-likelihood score (0–1) when the answer carries one. */
  score: number | null;
  ms: number;
}

/** The score from the answer shapes seen in Originality.ai's descriptions; null when none fits. */
export function readScore(json: unknown): number | null {
  const j = json as Record<string, any> | null;
  const candidates = [j?.score?.ai, j?.ai?.score, j?.data?.ai?.score, j?.results?.ai?.confidence?.AI, j?.score];
  for (const c of candidates) if (typeof c === 'number' && Number.isFinite(c)) return c;
  return null;
}

export async function scanArticleText(
  text: string,
  opts: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number; now?: () => number; title?: string } = {},
): Promise<DetectorResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => Date.now());
  const t0 = now();
  const key = env.ORIGINALITY_API_KEY?.trim();
  if (!key) return { provider: 'originality', status: 'skipped_no_key', score: null, ms: 0 };
  try {
    const res = await (opts.fetchImpl ?? fetch)(env.ORIGINALITY_API_URL?.trim() || ORIGINALITY_DEFAULT_URL, {
      method: 'POST',
      headers: { 'X-OAI-API-KEY': key, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ content: text, ...(opts.title ? { title: opts.title } : {}) }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
    if (!res.ok) return { provider: 'originality', status: 'error', score: null, ms: now() - t0 };
    const score = readScore(await res.json().catch(() => null));
    return { provider: 'originality', status: score === null ? 'no_score' : 'ok', score, ms: now() - t0 };
  } catch {
    return { provider: 'originality', status: 'error', score: null, ms: now() - t0 };
  }
}
