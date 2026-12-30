/**
 * What has already been written for each plan page (31 Dec 2026): so the plan, the single-post
 * picker and the bulk list can say "1 article written for this keyword" and leave it unticked.
 *
 * An article counts for a page when it was written for that page (its generation names the page,
 * or the page names the generation), or when it was written for the same keyword anywhere else on
 * the site (typed by hand, or a bulk run). Generations keep their parameters as JSON text.
 */
import type { PlanItemRow } from '../../models/keyword-plans.js';

export interface PlanArticle {
  generation_id: number;
  title: string;
  created_at: string;
  /** Written from this page ("Write this page", the picker, a bulk run from the plan). */
  for_page: boolean;
}

export interface GenerationLite {
  id: number;
  created_at: string;
  parameters: string | null;
}

/** Article generations, newest first, that the lookup reads for one site. */
export const ARTICLE_TYPES = ['content_v3', 'content_v2', 'content'] as const;
export const ARTICLES_PER_PAGE = 5;
export const GENERATIONS_READ = 1000;

const norm = (s: unknown) => (typeof s === 'string' ? s.toLowerCase().replace(/\s+/g, ' ').trim() : '');

export function matchArticles(
  items: Array<Pick<PlanItemRow, 'id' | 'main_keyword' | 'generation_id'>>,
  generations: GenerationLite[],
): Map<number, PlanArticle[]> {
  const parsed = generations.map((g) => {
    let p: Record<string, unknown> = {};
    try {
      const v = g.parameters ? JSON.parse(g.parameters) : {};
      if (v && typeof v === 'object') p = v as Record<string, unknown>;
    } catch {
      /* not JSON: matched by nothing */
    }
    const title = typeof p.title === 'string' && p.title.trim() ? p.title.trim() : typeof p.seed_keyword === 'string' ? p.seed_keyword.trim() : '';
    return { id: g.id, created_at: g.created_at, item: Number(p.plan_item_id) || 0, keyword: norm(p.seed_keyword), title };
  });
  const out = new Map<number, PlanArticle[]>();
  for (const it of items) {
    const kw = norm(it.main_keyword);
    const list: PlanArticle[] = [];
    for (const g of parsed) {
      const forPage = g.item === it.id || (it.generation_id !== null && g.id === it.generation_id);
      if (!forPage && !(kw && g.keyword === kw)) continue;
      list.push({ generation_id: g.id, title: g.title.slice(0, 200), created_at: g.created_at, for_page: forPage });
      if (list.length >= ARTICLES_PER_PAGE) break;
    }
    if (list.length) out.set(it.id, list);
  }
  return out;
}
