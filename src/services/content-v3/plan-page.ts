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

export type PlanPageType = 'service' | 'local_article' | 'wider_article';

export interface PlanPageBrief {
  supporting: string[];
  questions: string[];
  local_details: string[];
  /** The card's page type (30 Dec 2026): what kind of page the Writer is writing. */
  page_type?: PlanPageType;
}

const PAGE_TYPES: ReadonlySet<string> = new Set(['service', 'local_article', 'wider_article']);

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
    ...(typeof r.page_type === 'string' && PAGE_TYPES.has(r.page_type) ? { page_type: r.page_type as PlanPageType } : {}),
  };
  return page.supporting.length || page.questions.length || page.local_details.length || page.page_type ? page : undefined;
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

/**
 * A saved plan page (keyword_plan_items) as the article chain's brief: its supporting searches, its
 * outline questions ("Questions to answer" on the card) and its local details. The plugin sends
 * only the page id; the server reads the page itself, so a request cannot invent its keywords.
 */
export function planPageFromItem(item: { supporting?: unknown; outline?: unknown; local_details?: unknown; page_type?: unknown } | null | undefined): PlanPageBrief | undefined {
  if (!item) return undefined;
  return parsePlanPage({ supporting: item.supporting, questions: item.outline, local_details: item.local_details, page_type: item.page_type });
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

/** Supporting searches named to the Writer: enough to shape the article, few enough never to read as a keyword list. */
export const PLAN_PAGE_WRITER_SEARCHES = 12;

/**
 * The Writer's extra instruction (29 Dec 2026, plugin "Write this page"): the page type (30 Dec),
 * the page's supporting searches, then its local details, then the user's own text. The searches already reach the
 * Title, Research and Planner as search data; here the Writer is told they are this page's own,
 * so the article answers them in the searcher's words, where they fit, never as a list.
 */
/**
 * What each page type asks of the article (30 Dec 2026). A service page is for someone ready to
 * hire; an article is for someone still weighing it up or learning, and hands a reader who is
 * ready over to the business.
 */
export const PAGE_TYPE_INSTRUCTIONS: Readonly<Record<PlanPageType, string>> = Object.freeze({
  service:
    "This is the business's service page, for people ready to hire. Say early and plainly what the business does and where, then what the job involves, what changes the price, how long it takes, and why to choose this business. End with a clear way to get in touch. Keep background teaching short.",
  local_article:
    'This is a local article, for people in the area weighing the job up. Answer their questions with local detail. Where a reader would be ready to act, say plainly that the business does this work in the area.',
  wider_article:
    'This is an article, for people learning about the topic. Answer it fully and helpfully, as a guide, not a sales page. Mention the business only where it truly helps the reader, and say plainly that it can do the work for a reader who would rather hire.',
});

/**
 * The page type for the Title and Planner steps (31 Dec 2026), as <page_type>: so a service page
 * gets a service title and plan, not a how-to guide that the Writer is then told to sell from.
 */
export const PAGE_TYPE_BRIEFS: Readonly<Record<PlanPageType, string>> = Object.freeze({
  service: "The business's service page, for people ready to hire: what the business does and where, what changes the price, how long it takes, why choose it. Not a how-to guide for doing the job yourself.",
  local_article: 'A local article, for people in the area weighing the job up: their questions, answered with local detail.',
  wider_article: 'An article, for people learning about the topic: a helpful guide, not a sales page.',
});

/** The <page_type> text for a plan page, or undefined. */
export const pageTypeBrief = (page: PlanPageBrief | undefined): string | undefined => (page?.page_type ? PAGE_TYPE_BRIEFS[page.page_type] : undefined);

export function planPageInstruction(page: PlanPageBrief | undefined, anythingElse?: string): string | undefined {
  const own = anythingElse?.trim();
  const lines: string[] = [];
  if (page?.page_type) lines.push(PAGE_TYPE_INSTRUCTIONS[page.page_type]);
  const searches = page?.supporting.slice(0, PLAN_PAGE_WRITER_SEARCHES) ?? [];
  if (searches.length) {
    lines.push(`This page is also the answer to these searches: ${searches.join('; ')}. Cover each one the article can honestly answer, in the searcher's own words where they read naturally (a heading or a sentence). Never list them as keywords, and skip any that do not fit.`);
  }
  if (page?.local_details.length) lines.push(`Local details to include where they fit naturally: ${page.local_details.join('; ')}.`);
  if (own) lines.push(own);
  return lines.length ? lines.join('\n') : undefined;
}

const STOP = new Set(['a', 'an', 'the', 'for', 'of', 'in', 'on', 'to', 'and', 'or', 'my', 'your', 'is', 'are', 'do', 'does', 'how', 'what', 'near', 'me', 'with', 'at', 'by']);
const words = (s: string) => s.toLowerCase().replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/g, ' ').replace(/[^a-z0-9$]+/g, ' ').split(' ').filter(Boolean);
const stem = (w: string) => w.replace(/(ies|es|s|ing|ed)$/, '');

/**
 * How many of the page's supporting searches the article covers: every meaningful word of the
 * search (word forms folded) appears in the article. A measure for the admin, not a gate.
 */
export function planPageCoverage(page: PlanPageBrief | undefined, html: string): { supporting: number; covered: number; missing: string[] } | null {
  if (!page?.supporting.length) return null;
  const have = new Set(words(html).map(stem));
  const missing: string[] = [];
  let covered = 0;
  for (const k of page.supporting) {
    const need = words(k).filter((w) => !STOP.has(w)).map(stem);
    if (need.length && need.every((w) => have.has(w))) covered += 1;
    else missing.push(k);
  }
  return { supporting: page.supporting.length, covered, missing: missing.slice(0, 15) };
}
