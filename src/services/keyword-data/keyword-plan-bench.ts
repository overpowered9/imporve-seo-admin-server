/**
 * The keyword plan benchmark: one score out of 100 for how useful a finished plan is to the
 * business owner who gets it. Pure: a plan and its keyword list in, points and reasons out.
 * src/scripts/keyword-plan-bench.ts runs it over recorded searches (bench/keyword-plan/*.json).
 *
 * What a good plan is, and the points for each:
 *
 *   coverage      20  The plan uses what the search found: the share of the list's searches a month
 *                     that sit on a page (10), and enough distinct pages for the size of the list (10).
 *   distinct      20  One page per need. Two pages asking for the same thing ("dog groomer",
 *                     "dog groomers close to me") compete with each other in Google.
 *   cohesion      15  A page's supporting searches ask for the page's own need, not a nearby one
 *                     ("cat grooming" is not a "mobile grooming" search).
 *   fit           15  The pages are for services this business offers. A search asking for a way
 *                     of working the business never mentions (mobile, at home, self-service) is
 *                     a page about somebody else's business: in the first ten a visible mistake
 *                     (counts double), further down a suggestion the owner can dismiss (a third).
 *   checked       15  Page one was really looked at for the pages that matter: the first ten count
 *                     double. An unchecked page's chance, type, outline and competitors are guesses.
 *   ready         10  Pages a writer can start: an outline (3+ questions), or a service page with
 *                     the map's firms to beat.
 *   mix            5  When people ask questions, some pages answer them (articles).
 *
 * A plan built from fewer than BENCH_THIN_LIST usable keywords is capped at BENCH_THIN_CAP.
 *
 * Target: 80 on every recorded case. The rules are deliberately simple and readable; each lost
 * point comes with a reason that names the pages, so a score can be checked by eye.
 */
import type { FinderItem } from './keyword-finder.service.js';
import type { BusinessContext } from './keyword-relevance.js';
import { modesNotOffered, needKey, resultKey, sellsProducts, type PlanPage } from './keyword-plan.js';

export { modesNotOffered };

export const BENCH_TARGET = 80;
/**
 * A plan whose search found fewer usable keywords than this cannot be judged complete: one page
 * from a list of one checks itself, covers itself and is ready, and scored 92 (27 Dec 2026). Its
 * total is capped at BENCH_THIN_CAP, below the target, and the note says why.
 */
export const BENCH_THIN_LIST = 30;
export const BENCH_THIN_CAP = 60;

export interface BenchInput {
  pages: PlanPage[];
  /** The plan's whole keyword list (items + near_me). Null for an old plan without one: coverage is then scored from pages only. */
  list: FinderItem[] | null;
  business: BusinessContext | null;
  /** The seed, niche and business type words (ignoreWordsFor): what every search shares. */
  ignoreWords?: ReadonlySet<string>;
  /** Page one per keyword, when known (recorded cases): two searches Google answers with the same results are one need, whatever their words. */
  serp?: ReadonlyMap<string, { top: Array<{ site?: string | null; page?: string | null; title?: string | null }>; shopping_units?: number; has_local_pack?: boolean }>;
}

export interface BenchPart {
  key: 'coverage' | 'distinct' | 'cohesion' | 'fit' | 'checked' | 'ready' | 'mix';
  points: number;
  max: number;
  /** Why points were lost, naming pages. */
  notes: string[];
}

export interface BenchScore {
  total: number;
  parts: BenchPart[];
}

const QUESTION_RE = /^(how|what|why|when|where|which|who|can|does|do|is|are|should|will)\b/i;

function demandOf(i: FinderItem): number {
  const v = i.estimated_demand ?? i.volume_used ?? i.local_volume ?? null;
  return v && v > 0 ? v : 0;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const quote = (xs: string[], n = 4) => xs.slice(0, n).map((x) => `"${x}"`).join(', ') + (xs.length > n ? ` and ${xs.length - n} more` : '');

/** Weight of a page by its place in the plan: the first ten count double. */
const weightAt = (index: number) => (index < 10 ? 2 : 1);

/**
 * Pages whose need is the same as an earlier page's: the same page one (4+ shared results), or the
 * same need key unless page one says they differ (both checked, under 3 shared).
 */
export function duplicatePages(pages: PlanPage[], ignore: ReadonlySet<string> = new Set()): Array<{ page: number; same_as: number }> {
  const keys = pages.map((p) => needKey(p.main_keyword, ignore));
  const tops = pages.map((p) => new Set((p.score_parts.page_one?.top ?? []).map((t) => `${t.site}|${(t.title ?? '').trim().toLowerCase()}`)));
  const out: Array<{ page: number; same_as: number }> = [];
  for (let i = 1; i < pages.length; i++) {
    for (let j = 0; j < i; j++) {
      let shared = 0;
      if (tops[i].size && tops[j].size) for (const t of tops[i]) if (tops[j].has(t)) shared += 1;
      const differ = tops[i].size > 0 && tops[j].size > 0 && shared < 3;
      if ((keys[i] === keys[j] && !differ) || shared >= 4) {
        out.push({ page: i, same_as: j });
        break;
      }
    }
  }
  return out;
}

const needWords = (k: string, ignore: ReadonlySet<string>) => needKey(k, ignore).split(' ').filter((w) => w && w !== '?' && w !== '$');

/**
 * A supporting search belongs on a page when it has at least half of the page's need words ("dog
 * paw trimmer" on "dog nail trimming"; not "dog spa"). On the core page (the service itself, no
 * need words left), a search may add one word, unless that need has a page of its own in the plan
 * (`ownPages`: need keys of the other pages' mains).
 */
export function belongsOn(main: string, supporting: string, ignore: ReadonlySet<string> = new Set(), ownPages: ReadonlySet<string> = new Set()): boolean {
  const m = needWords(main, ignore);
  const s = new Set(needWords(supporting, ignore));
  if (m.length === 0) return s.size === 0 || (s.size === 1 && !ownPages.has(needKey(supporting, ignore).replace(/^[?$] /, '')));
  const have = m.filter((w) => s.has(w)).length;
  return have >= Math.ceil(m.length / 2);
}

const sellsProductsOn = (s: { shopping_units?: number; has_local_pack?: boolean } | undefined) =>
  !!s && sellsProducts({ shopping_units: s.shopping_units ?? 0, has_local_pack: !!s.has_local_pack });

/** Results two searches share on page one (by page address); 0 when either was not checked. */
function sharedResults(serp: BenchInput['serp'], a: string, b: string): number {
  const x = serp?.get(a);
  const y = serp?.get(b);
  if (!x || !y) return 0;
  const ys = new Set(y.top.map(resultKey).filter(Boolean));
  return new Set(x.top.map(resultKey).filter((p) => p && ys.has(p))).size;
}

export function scorePlanBench(input: BenchInput): BenchScore {
  const { pages, list, business } = input;
  const ignore = input.ignoreWords ?? new Set<string>();
  const parts: BenchPart[] = [];
  const n = pages.length;
  if (!n) {
    return { total: 0, parts: [{ key: 'coverage', points: 0, max: 20, notes: ['The plan has no pages.'] }] };
  }

  // ---- coverage ----
  let thin = false;
  {
    const notes: string[] = [];
    const dups = duplicatePages(pages, ignore);
    const distinct = n - dups.length;
    // What a plan should cover: the list as the plan reads it, less product searches (page one sells
    // things) and ways of working the business does not offer (pushed down on purpose).
    const pool = (list ?? []).filter(
      (i) => (i.light !== 'red' || i.is_seed || i.long_tail) && !sellsProductsOn(input.serp?.get(i.keyword)) && modesNotOffered(i.keyword, business).length === 0,
    );
    const wantPages = list ? Math.min(30, Math.max(5, Math.ceil(pool.length / 12))) : 30;
    const pagePoints = 10 * clamp01(distinct / wantPages);
    if (distinct < wantPages) notes.push(`${distinct} distinct pages for a list of ${pool.length || 'unknown size'}; ${wantPages} expected.`);
    let demandPoints = 10;
    if (list) {
      // On a page by name, or asking for the same need as a keyword on a page ("best pet grooming near me" is served by the "pet grooming" page).
      const onPage = new Set(pages.flatMap((p) => [p.main_keyword, ...p.supporting]));
      const needs = new Set(pages.flatMap((p) => [p.main_keyword, ...p.supporting]).map((k) => needKey(k, ignore)));
      const isCovered = (k: string) => onPage.has(k) || needs.has(needKey(k, ignore));
      const total = pool.reduce((s, i) => s + demandOf(i), 0);
      const covered = pool.filter((i) => isCovered(i.keyword)).reduce((s, i) => s + demandOf(i), 0);
      const share = total > 0 ? covered / total : 1;
      // 70% of the list's demand on a page is full marks: the rest is long tail and noise.
      demandPoints = 10 * clamp01(share / 0.7);
      if (share < 0.7) {
        const missed = pool.filter((i) => !isCovered(i.keyword)).sort((a, b) => demandOf(b) - demandOf(a)).map((i) => i.keyword);
        notes.push(`${Math.round(share * 100)}% of the list's searches a month are on a page. Biggest left out: ${quote(missed, 5)}.`);
      }
    } else notes.push('No keyword list saved with this plan: the demand share is not scored (full marks given).');
    if (list && pool.length < BENCH_THIN_LIST) {
      thin = true;
      notes.push(`The search behind the plan found only ${pool.length} usable keyword${pool.length === 1 ? '' : 's'} (under ${BENCH_THIN_LIST}): the total is capped at ${BENCH_THIN_CAP}.`);
    }
    parts.push({ key: 'coverage', points: round1(pagePoints + demandPoints), max: 20, notes });
  }

  // ---- distinct ----
  {
    const dups = duplicatePages(pages, ignore);
    const share = dups.length / n;
    // Every duplicate costs twice its share: a third of the plan duplicated is a third of the points.
    const points = 20 * clamp01(1 - 2 * share);
    const notes = dups.map((d) => `Page ${d.page + 1} "${pages[d.page].main_keyword}" asks for the same as page ${d.same_as + 1} "${pages[d.same_as].main_keyword}".`);
    parts.push({ key: 'distinct', points: round1(points), max: 20, notes });
  }

  // ---- cohesion ----
  {
    let all = 0;
    let off = 0;
    const notes: string[] = [];
    const mainNeeds = new Set(pages.map((p) => needWords(p.main_keyword, ignore).join(' ')).filter(Boolean));
    pages.forEach((p, i) => {
      const wrong = p.supporting.filter((s) => !belongsOn(p.main_keyword, s, ignore, mainNeeds) && sharedResults(input.serp, p.main_keyword, s) < 3);
      all += p.supporting.length;
      off += wrong.length;
      if (wrong.length) notes.push(`Page ${i + 1} "${p.main_keyword}" carries ${quote(wrong, 3)}.`);
    });
    const points = all ? 15 * (1 - off / all) : 15;
    parts.push({ key: 'cohesion', points: round1(points), max: 15, notes });
  }

  // ---- fit ----
  {
    let weight = 0;
    let unfit = 0;
    const notes: string[] = [];
    pages.forEach((p, i) => {
      const w = weightAt(i);
      weight += w;
      const modes = modesNotOffered(p.main_keyword, business);
      if (modes.length) {
        unfit += i < 10 ? w : w / 3;
        notes.push(`Page ${i + 1} "${p.main_keyword}" asks for ${modes.join(' and ')}, which the business does not mention.`);
      }
    });
    // Three times the share: one wrong page in the first ten is already a visible mistake.
    const points = 15 * clamp01(1 - 3 * (unfit / weight));
    parts.push({ key: 'fit', points: round1(points), max: 15, notes });
  }

  // ---- checked ----
  {
    let weight = 0;
    let got = 0;
    const missing: string[] = [];
    pages.forEach((p, i) => {
      const w = weightAt(i);
      weight += w;
      if (p.checked) got += w;
      else if (i < 10) missing.push(`${i + 1} "${p.main_keyword}"`);
    });
    const notes = missing.length ? [`Not checked in the first ten: pages ${missing.join(', ')}.`] : [];
    const unchecked = pages.filter((p) => !p.checked).length;
    if (unchecked) notes.push(`${unchecked} of ${n} pages were never checked.`);
    parts.push({ key: 'checked', points: round1(15 * (got / weight)), max: 15, notes });
  }

  // ---- ready ----
  {
    const ready = pages.filter((p) => p.outline.length >= 3 || (p.page_type === 'service' && p.checked && p.map_firms.length > 0));
    const notes = ready.length < n ? [`${n - ready.length} of ${n} pages have no outline and no map firms to beat.`] : [];
    parts.push({ key: 'ready', points: round1(10 * (ready.length / n)), max: 10, notes });
  }

  // ---- mix ----
  {
    const questions = (list ?? []).filter((i) => QUESTION_RE.test(i.keyword));
    const articles = pages.filter((p) => p.page_type === 'local_article' || p.page_type === 'wider_article').length;
    let points = 5;
    const notes: string[] = [];
    if (list && questions.length >= 3) {
      points = 5 * clamp01(articles / 3);
      if (articles < 3) notes.push(`${questions.length} questions in the list (${quote(questions.map((q) => q.keyword), 3)}) but ${articles} article page(s).`);
    }
    parts.push({ key: 'mix', points: round1(points), max: 5, notes });
  }

  const sum = round1(parts.reduce((s, p) => s + p.points, 0));
  return { total: thin ? Math.min(sum, BENCH_THIN_CAP) : sum, parts };
}
