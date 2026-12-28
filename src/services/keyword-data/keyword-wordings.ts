/**
 * Keyword plans: other ways people word a service, for a seed that leads nowhere (28 Dec 2026).
 *
 * "College admissions consulting" has no search figures at all, and Google gives no ideas for a
 * phrase it has no figures for, so the search behind a plan came back with the seed alone. People
 * search "college admissions counselor" (1,900 a month). This call asks the model for those everyday
 * wordings. It invents nothing that reaches a plan: the Finder keeps a wording only when DataForSEO
 * has real search figures for it, and only uses it to ask Google for more ideas, which then go
 * through the same place, firm-name and relevance checks as every other keyword.
 */
import { anthropicProviderCall, promptVersionLabel, runModelCall, type ProviderCall } from '../model-call.js';
import { joinBlocks, tag } from '../content-v3-steps/xml.js';
import { isAdsKeywordAcceptable } from './dataforseo.client.js';
import { normalizeKeyword } from './keyword-data.types.js';
import { jsonObjects } from './keyword-plan-grouping.js';
import type { BusinessContext } from './keyword-relevance.js';

export const WORDINGS_MAX = 8;

/**
 * V2 (28 Dec 2026): also one phrase per listed service, worded so it cannot mean something else.
 * Case 7B listed "interview preparation"; Google's ideas for those words are job interviews, and
 * the most searched of them filled the widening's cap before any college search could join.
 */
export const WORDINGS_SYSTEM_V2 = `You help a small business find the words its customers type into Google.

The business described its service in its own words, and almost nobody searches those exact words. Give the short phrases real customers type when they look for what this business does:
- the everyday name for the main service, and the name of the person or firm who provides it;
- for each listed service, the phrase this business's customers would search, worded so it cannot mean anything else ("college interview prep", not "interview preparation"; "college application essay help", not "essay help").

Rules:
- This business's customers only. Never a different or wider service, a product, a degree or course to study, or a job-seeker search.
- Generic words only: no brand, firm or product names.
- No places and no "near me".
- 2 to 5 words each, lower case.
- At most ${WORDINGS_MAX} phrases, most searched first.

Answer with JSON only: {"phrases": ["...", "..."]}`;

export type SuggestWordings = (seed: string, ctx: BusinessContext) => Promise<{ phrases: string[]; cost_usd: number | null }>;

export function buildWordingsMessage(seed: string, ctx: BusinessContext): string {
  return `${joinBlocks([
    tag('service', seed),
    tag('niche', ctx.niche),
    tag('business_type', ctx.business_type),
    tag('services', ctx.services),
    tag('description', ctx.description),
  ])}\n\nGive the phrases.`;
}

/** The phrases from an answer: normalised, Google-Ads-acceptable, not the seed, at most WORDINGS_MAX. */
export function readWordingsAnswer(text: string, seed: string): string[] {
  const out: string[] = [];
  const s = normalizeKeyword(seed);
  for (const obj of jsonObjects(text)) {
    const list = (obj as { phrases?: unknown })?.phrases;
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      const k = normalizeKeyword(p);
      if (!k || k === s || out.includes(k) || !isAdsKeywordAcceptable(k) || /\bnear me\b/.test(k)) continue;
      out.push(k);
      if (out.length >= WORDINGS_MAX) return out;
    }
  }
  return out;
}

export function createWordingSuggester(deps: { model: string; call?: ProviderCall; log?: (l: string) => void }): SuggestWordings {
  const promptVersion = promptVersionLabel({ templateType: 'keyword_plan_wordings', source: 'fallback', text: WORDINGS_SYSTEM_V2 });
  return async (seed, ctx) => {
    const r = await runModelCall<string[]>({
      step: 'keyword_plan_wordings',
      model: deps.model,
      promptVersion,
      system: WORDINGS_SYSTEM_V2,
      user: buildWordingsMessage(seed, ctx),
      // The answer is short, but the model may think first: 400 tokens ran out before any text (28 Dec 2026).
      maxTokens: 2000,
      timeoutMs: 30_000,
      maxAttempts: 2,
      parse: (text) => readWordingsAnswer(text, seed),
      validate: (v) => (v.length === 0 ? 'no phrases' : null),
      call: deps.call ?? anthropicProviderCall,
      log: deps.log,
    });
    return { phrases: r.value, cost_usd: r.cost_usd };
  };
}
