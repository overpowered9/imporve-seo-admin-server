/**
 * A keyword plan page handed to the article chain (admin "Write this page", 29 Dec 2026).
 *
 * The plan already knows which searches one page must serve. Until now only its main keyword
 * reached the writer; the rest was shown on the card and lost. Here:
 *   - the page's supporting searches go first into <related_searches>,
 *   - its questions (from "People also ask") go first into <people_also_ask>,
 * so the Title, Research and Planner steps treat them as the searches this article answers, in
 * the shape those prompts already read (no prompt change). The page's local details reach the
 * Writer as an extra instruction beside the user's own "anything else".
 */
import type { Scope, ScopedItem, SearchDataInput } from '../content-v3-steps/types.js';

export interface PlanPageBrief {
  supporting: string[];
  questions: string[];
  local_details: string[];
}

export const PLAN_PAGE_LIMITS = Object.freeze({ supporting: 30, questions: 10, local_details: 8, text: 160, related: 30, paa: 15 });

/** Plan-level advice for the business, not something to write inside this article. */
const NOT_FOR_WRITER = /^link to this page from every article/i;

const list = (raw: unknown, max: number): string[] => {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== 'string') continue;
    const t = v.replace(/\s+/g, ' ').trim().slice(0, PLAN_PAGE_LIMITS.text);
    if (t) out.push(t);
    if (out.length >= max) break;
  }
  return out;
};

/** The request's plan_page, bounded; undefined when absent or empty. */
export function parsePlanPage(raw: unknown): PlanPageBrief | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const page: PlanPageBrief = {
    supporting: list(r.supporting, PLAN_PAGE_LIMITS.supporting),
    questions: list(r.questions, PLAN_PAGE_LIMITS.questions),
    local_details: list(r.local_details, PLAN_PAGE_LIMITS.local_details).filter((d) => !NOT_FOR_WRITER.test(d)),
  };
  return page.supporting.length || page.questions.length || page.local_details.length ? page : undefined;
}

const key = (s: string) => s.toLowerCase().replace(/[?.!]+$/, '').replace(/\s+/g, ' ').trim();

function merge(first: string[], rest: ScopedItem[] | undefined, scope: Scope, max: number): ScopedItem[] {
  const seen = new Set<string>();
  const out: ScopedItem[] = [];
  for (const it of [...first.map((text) => ({ text, scope })), ...(rest ?? [])]) {
    const k = key(it.text);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(it);
    if (out.length >= max) break;
  }
  return out;
}

/** The search data block with the plan page's searches and questions first. */
export function withPlanPage(block: SearchDataInput | null, page: PlanPageBrief | undefined, scope: Scope): SearchDataInput | null {
  if (!page || (!page.supporting.length && !page.questions.length)) return block;
  return {
    ...(block ?? {}),
    related_searches: merge(page.supporting, block?.related_searches, scope, PLAN_PAGE_LIMITS.related),
    people_also_ask: merge(page.questions, block?.people_also_ask, scope, PLAN_PAGE_LIMITS.paa),
  };
}

/** The Writer's extra instruction: the page's local details, then the user's own text. */
export function planPageInstruction(page: PlanPageBrief | undefined, anythingElse?: string): string | undefined {
  const own = anythingElse?.trim();
  if (!page?.local_details.length) return own || undefined;
  const line = `Local details to include where they fit naturally: ${page.local_details.join('; ')}.`;
  return own ? `${line}\n${own}` : line;
}
