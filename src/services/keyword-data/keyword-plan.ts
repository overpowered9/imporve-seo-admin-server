/**
 * The keyword plan (docs/KEYWORD_ALGORITHM.md, steps 4–7): the Finder's cleaned list turned into
 * pages to write, best first.
 *
 *   4. Group into pages. The best ~16 keywords ("main candidates") get a page-one check; one that
 *      shares 3+ page-one results with a page's main joins it. Every other keyword is placed by the
 *      model on one of those pages or a new one (Haiku, 100 keywords a call); without the model, by
 *      shared words. Pages asking for the same need are merged; the rest of the check budget goes
 *      to the plan's top pages, and pages Google answers with the same results are merged.
 *      Benchmark: keyword-plan-bench.ts.
 *   5. Page one per page: mobile, from the business city. Page type by what the searcher wants
 *      (pageTypeFor: a hire search → service page, map or not; the map supports unclear searches;
 *      3+ results about the area → local article; else wider article; product carousels → skip,
 *      except one beside the map: sellsProducts). Chance = beatable results ÷ 10.
 *   6. Score = demand × buying stage × chance × customer value × map. "Start here": 3–5 checked pages (startHere).
 *   7. The plan: page type, main and supporting keywords, Local demand label, outline from
 *      "People also ask", local details to include, the map firms for the Google Business to-do.
 *
 * Start values are marked; the pilot tunes them. Labels use provisional thresholds until Nathan's
 * arrive (KEYWORD_PLAN_LABEL_PROVEN / _STEADY).
 *
 * Site strength (Phase 2) is not known yet, so a local firm on page one counts as half beatable.
 */
import type { FinderItem, FinderResult } from './keyword-finder.service.js';
import type { SerpSignal } from './serp-signal.service.js';
import { createCompetitorMatcher, createPlaceFilter, placesInKeyword, variantKey, type PlaceFilterArea } from './keyword-clean.js';
import { normalizePlace } from '../search-data/towns.js';
import type { BusinessContext, RelevanceStage } from './keyword-relevance.js';

// ---------- start values ----------

export const PLAN_DEFAULTS = Object.freeze({
  /** Keywords given their own page-one check before grouping; the rest of the budget goes to the plan's top pages. */
  mainCandidates: 16,
  /** Most page-one checks in one plan (main candidates + new groups' mains). */
  maxChecks: 40,
  /** A keyword sharing this many page-one results with a page's main joins it (tuned on the benchmark). */
  sharedResults: 4,
  /** Below this many shared results, page one says two searches differ: words alone never merge them. */
  apartBelow: 3,
  /** At least this many of the top ten about the town or state → a local article. */
  localResults: 3,
  /** Pages in a plan. */
  maxPages: 30,
  /** Supporting keywords listed per page. */
  maxSupporting: 12,
  /**
   * Leftover keywords the model places (one call, ~6,000 tokens out). A plan's list can hold up to
   * 1,000 since 26 Dec 2026; past this many, in the Finder's order, a keyword only joins an existing
   * page when it shares its words, and never starts a page of its own. Every keyword stays in the
   * plan's full list either way.
   */
  modelPlaced: 300,
  /** Leftover keywords per grouping call: several short answers, not one long one. */
  placeBatch: 100,
  /** Articles kept in a plan when the list has them, even when service pages outscore them (they link to the service pages). */
  minArticles: 6,
  /** Demand given to a keyword Google has no figure for: it exists, it is small. */
  longTailDemand: 5,
});

/**
 * How close the searcher is to hiring: the one intent weight in the score (30 Dec 2026). It
 * replaces three that stacked (page type × funnel stage × "a way of working not offered"), which
 * counted one thing two or three times: a wider-topic article ended at 0.2 × 0.15 = 3%. A way of
 * working the business does not offer, and the top of the funnel, are still ranked after the rest
 * (rank()), so they need no score penalty of their own.
 */
export type BuyingStage = 'hire' | 'compare' | 'learn';
export const BUYING_STAGE_WEIGHT = Object.freeze({ hire: 1.0, compare: 0.5, learn: 0.2 });
/** The map is a supporting signal: people near the business pick from it. No penalty for an AI summary (removed 30 Dec 2026). */
export const ADJUST = Object.freeze({ map: 1.2 });
/** "Start here": the first pages to write, all checked on Google (startHere). */
export const START_HERE = Object.freeze({ min: 3, max: 5, minDemand: 10 });
/** Customer value never goes below this: a keyword nobody bids on is still a customer. */
export const MIN_CUSTOMER_VALUE = 0.2;

export type PageType = 'service' | 'local_article' | 'wider_article' | 'skip';
export type DemandLabel = 'Proven' | 'Steady' | 'Niche, easy win' | 'Niche';

/** Provisional until Nathan's thresholds: searches a month across the service area. */
export function labelThresholds(env: NodeJS.ProcessEnv = process.env): { proven: number; steady: number; easyChance: number } {
  const n = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  return { proven: n(env.KEYWORD_PLAN_LABEL_PROVEN, 200), steady: n(env.KEYWORD_PLAN_LABEL_STEADY, 30), easyChance: n(env.KEYWORD_PLAN_EASY_CHANCE, 0.5) };
}

// ---------- page one ----------

/** Big national sites a new local page rarely displaces. */
const HARD_SITES = [
  'forbes.com', 'angi.com', 'homeadvisor.com', 'yelp.com', 'thumbtack.com', 'nolo.com', 'findlaw.com', 'justia.com', 'avvo.com',
  'lawyers.com', 'martindale.com', 'webmd.com', 'mayoclinic.org', 'healthline.com', 'clevelandclinic.org', 'wikipedia.org',
  'amazon.com', 'homedepot.com', 'lowes.com', 'bbb.org', 'consumerreports.org', 'nerdwallet.com', 'bankrate.com',
  'thisoldhouse.com', 'bobvila.com', 'familyhandyman.com', 'bhg.com', 'nytimes.com', 'usnews.com', 'investopedia.com',
  'zocdoc.com', 'healthgrades.com', 'colgate.com', 'aspendental.com', 'mrrooter.com', 'rotorooter.com', 'servicemaster.com',
  'terminix.com', 'orkin.com', 'trulawn.com', 'carfax.com', 'repairpal.com', 'kbb.com', 'edmunds.com', 'akc.org', 'petsmart.com',
  'chewy.com', 'rover.com', 'care.com', 'gov',
];
/** Thin directories and lead sites: a real local page beats them. */
const THIN_SITES = [
  'expertise.com', 'threebestrated.com', 'bark.com', 'porch.com', 'networx.com', 'fixr.com', 'superpages.com', 'yellowpages.com',
  'mapquest.com', 'manta.com', 'chamberofcommerce.com', 'birdeye.com', 'buildzoom.com', 'homeguide.com', 'todayshomeowner.com',
  'citysearch.com', 'local.com', 'yellowbook.com', 'merchantcircle.com', 'brownbook.net', 'hotfrog.com', 'cylex.us.com',
];

function hostMatches(site: string, list: string[]): boolean {
  const s = site.toLowerCase();
  return list.some((h) => s === h || s.endsWith(`.${h}`) || (h === 'gov' && s.endsWith('.gov')));
}

/**
 * Page one sells things: product carousels with no map, or two or more of them. One carousel beside
 * the map of local firms is a mixed search ("dog nail trimming"), and the map says local customers.
 */
export function sellsProducts(signal: Pick<SerpSignal, 'shopping_units' | 'has_local_pack'>): boolean {
  return signal.shopping_units >= 2 || (signal.shopping_units >= 1 && !signal.has_local_pack);
}

export interface PageOne {
  page_type: PageType;
  /** 0–1: beatable results ÷ 10. */
  chance: number;
  /** Results about the area (town or state named in the title or path). */
  local_results: number;
  beatable: number;
  hard: number;
  /** Each result and how it was read (admin: why the chance is what it is). */
  top: PageOneResult[];
}

/** One page-one result as the plan read it. */
export interface PageOneResult {
  rank: number;
  site: string;
  title: string | null;
  /** ugc/thin/other_place: beatable · hard: a big national site · local_firm: counts half (site strength is Phase 2). */
  kind: 'ugc' | 'thin' | 'other_place' | 'hard' | 'local_firm';
  in_area: boolean;
}

/** What page one showed for a page, kept with its score (admin only; never sent to users). */
export interface PageOneEvidence {
  keyword: string;
  map_pack: boolean;
  shopping_units: number;
  ai_overview: boolean;
  local_results: number;
  beatable: number;
  hard: number;
  top: PageOneResult[];
}

/**
 * What the page says about the page to write. `inArea` tells whether a result is about the
 * service area; `otherPlace` whether it is about somewhere else (beatable: wrong town).
 */
export function readPageOne(
  signal: SerpSignal,
  inArea: (text: string) => boolean,
  otherPlace: (text: string) => boolean,
  opts: { localResults?: number } = {},
): PageOne {
  const top = signal.top.slice(0, 10);
  let local = 0;
  let beatable = 0;
  let hard = 0;
  const read: PageOneResult[] = [];
  for (const r of top) {
    const text = `${r.title ?? ''} ${(r.page ?? '').replace(/[/.-]+/g, ' ')}`;
    const in_area = inArea(text);
    if (in_area) local += 1;
    let kind: PageOneResult['kind'];
    if (r.is_ugc) kind = 'ugc';
    else if (hostMatches(r.site, THIN_SITES)) kind = 'thin';
    else if (otherPlace(text)) kind = 'other_place';
    else if (hostMatches(r.site, HARD_SITES)) kind = 'hard';
    // A local firm: its strength against the user's site is Phase 2. Half until then.
    else kind = 'local_firm';
    if (kind === 'hard') hard += 1;
    else beatable += kind === 'local_firm' ? 0.5 : 1;
    read.push({ rank: r.rank, site: r.site, title: r.title ?? null, kind, in_area });
  }
  let page_type: PageType;
  if (sellsProducts(signal)) page_type = 'skip';
  else if (signal.has_local_pack) page_type = 'service';
  else if (local >= (opts.localResults ?? PLAN_DEFAULTS.localResults)) page_type = 'local_article';
  else page_type = 'wider_article';
  // Fewer than ten results: the empty places are open.
  const open = Math.max(0, 10 - top.length);
  return { page_type, chance: Math.min(1, (beatable + open) / 10), local_results: local, beatable, hard, top: read };
}

// ---------- grouping ----------

/**
 * One page-one result as a page, for "two searches share results". On mobile Google mostly shows
 * the site alone, and directories (Yelp, Thumbtack) hold page one for every search in a niche, so
 * the site is not enough: without a path, the title tells Yelp's "Best Mobile Pet Grooming" list
 * from its "Best Dog Grooming" list.
 */
export function resultKey(r: { site?: string | null; page?: string | null; title?: string | null }): string {
  if (r.page && r.page.includes('/')) return r.page;
  const site = r.page || r.site || '';
  return site ? `${site}|${(r.title ?? '').trim().toLowerCase()}` : '';
}

/**
 * Checked keywords → pages: a keyword joins the page whose main keyword shares the most page-one
 * results with it, at least `min`; otherwise it starts a page. Compared with the main only, never with members: a
 * chain of small overlaps ("mobile grooming" → "pet grooming" → "cat grooming") is not one page.
 * Give the keywords best first (the Finder's order). `kindOf`: keywords of different kinds never
 * share a page, whatever page one shows (a question and a service; "mobile grooming" and "dog
 * grooming" for a salon).
 */
export function clusterBySharedResults(
  keys: string[],
  pagesOf: (k: string) => string[],
  min = PLAN_DEFAULTS.sharedResults,
  kindOf: (k: string) => string = () => '',
): string[][] {
  const groups: Array<{ main: Set<string>; kind: string; keys: string[] }> = [];
  for (const k of keys) {
    const set = new Set(pagesOf(k).filter(Boolean));
    const kind = kindOf(k);
    // The page it shares the most with (the earlier one on a tie), not merely the first that passes.
    let g: (typeof groups)[number] | undefined;
    let most = min - 1;
    for (const x of groups) {
      if (x.kind !== kind) continue;
      let shared = 0;
      for (const p of set) if (x.main.has(p)) shared += 1;
      if (shared > most) {
        most = shared;
        g = x;
      }
    }
    if (g) g.keys.push(k);
    else groups.push({ main: set, kind, keys: [k] });
  }
  return groups.map((g) => g.keys);
}

const QUESTION_RE = /^(how|what|why|when|where|which|who|can|does|do|is|are|should|will)\b/i;

const TOPIC_NOISE = new Set([
  'near', 'me', 'my', 'best', 'top', 'cheap', 'affordable', 'local', 'cost', 'costs', 'price', 'prices', 'how', 'much', 'what',
  'is', 'are', 'does', 'do', 'can', 'why', 'when', 'should', 'i', 'you', 'it', 'company', 'companies', 'service', 'services',
  'contractor', 'contractors', 'average', 'per', 'vs', 'or',
]);

/** Words that say how or where to find a business, not what it does ("the groomer close to me"). */
const NEED_FILLER = new Set([
  'the', 'a', 'an', 'in', 'area', 'close', 'to', 'for', 'of', 'at', 'around', 'nearby', 'by', 'with', 'and', 'on', 'your', 'good',
  'great', 'professional', 'rated', 'review', 'reviews', 'open', 'now', 'today', 'find', 'place', 'places', 'option', 'options',
  'inexpensive', 'low', 'expert', 'experts', 'quality', 'reliable', 'trusted', 'licensed',
]);
/** One word for one job, across niches: how a customer says it should not split a page. */
const SAME_WORD: Readonly<Record<string, string>> = Object.freeze({
  attorney: 'lawyer', law: 'lawyer', lawy: 'lawyer',
  clip: 'trim', clipp: 'trim', cut: 'trim', cutt: 'trim', trimm: 'trim',
  claw: 'nail',
  wash: 'bath', bathe: 'bath',
  fix: 'repair',
  physician: 'doctor',
  automobile: 'car', auto: 'car', vehicle: 'car',
  bicycle: 'bike', motorbike: 'motorcycle',
  workplace: 'work', job: 'work',
  dental: 'dentist',
});

/** "groomers", "groomer", "grooming" → "groom"; "dogs" → "dog". Deliberately crude: it only has to agree with itself. */
export function stemWord(w: string): string {
  const base =
    (w.length - 4 >= 4 && w.endsWith('ings') && w.slice(0, -4)) ||
    (w.length - 3 >= 4 && w.endsWith('ing') && w.slice(0, -3)) ||
    (w.length - 3 >= 4 && w.endsWith('ers') && w.slice(0, -3)) ||
    (w.length - 2 >= 4 && w.endsWith('er') && w.slice(0, -2)) ||
    (w.length - 1 >= 3 && w.endsWith('s') && !w.endsWith('ss') && w.slice(0, -1)) ||
    w;
  return SAME_WORD[base] ?? SAME_WORD[w] ?? base;
}

/** Shared words, for placing a keyword without the model: the words that are not noise or places, stemmed. */
export function topicWords(keyword: string, ignore: ReadonlySet<string> = new Set()): Set<string> {
  const placeWords = new Set(placesInKeyword(keyword).flatMap((m) => m.text.split(' ')));
  const ignored = new Set([...ignore].map(stemWord));
  return new Set(
    variantKey(keyword)
      .split(' ')
      .filter((w) => w && !TOPIC_NOISE.has(w) && !NEED_FILLER.has(w) && !placeWords.has(w) && !ignore.has(w))
      .map(stemWord)
      .filter((w) => !ignored.has(w)),
  );
}

/** The need a search asks for, as one comparable key: two searches with the same key are one page. */
export function needKey(keyword: string, ignore: ReadonlySet<string> = new Set()): string {
  // A question is answered by an article, a price search by prices: never the same as the service page with the same words.
  const words = ` ${keyword.toLowerCase()} `;
  const marks = `${QUESTION_RE.test(keyword) ? '? ' : ''}${PRICE_RE.test(words) ? '$ ' : ''}`;
  return `${marks}${[...topicWords(keyword, ignore)].sort().join(' ')}`;
}

const PRICE_RE = / (cost|costs|price|prices|pricing|rates|fee|fees|how much) /;

/**
 * The no-model fallback: a keyword joins the page whose main keyword's topic words it contains
 * all of (the most specific such page); otherwise pages are made from keywords with the same
 * topic words. A keyword with none left (only the service itself) joins the core page. Questions
 * only join questions: they are articles, not the service page.
 */
export function placeByWords(mains: string[], leftovers: string[], ignore: ReadonlySet<string> = new Set()): { assigned: Map<string, number>; fresh: string[][] } {
  const mainWords = mains.map((m) => topicWords(m, ignore));
  const mainAsks = mains.map((m) => QUESTION_RE.test(m));
  const assigned = new Map<string, number>();
  const rest = new Map<string, string[]>();
  for (const k of leftovers) {
    const w = topicWords(k, ignore);
    const asks = QUESTION_RE.test(k);
    let best = -1;
    let bestSize = 0;
    mainWords.forEach((mw, i) => {
      if (mainAsks[i] === asks && mw.size > 0 && [...mw].every((x) => w.has(x)) && mw.size > bestSize) {
        best = i;
        bestSize = mw.size;
      }
    });
    // Nothing left but the service itself ("best groomer near me"): the core page, if there is one.
    if (best < 0 && w.size === 0) best = mainWords.findIndex((mw, i) => mw.size === 0 && mainAsks[i] === asks);
    if (best >= 0) assigned.set(k, best);
    else {
      const key = `${asks ? '? ' : ''}${[...w].sort().join(' ')}`;
      const g = rest.get(key) ?? [];
      g.push(k);
      rest.set(key, g);
    }
  }
  return { assigned, fresh: [...rest.values()] };
}

/** The model's answer: each leftover keyword → an existing page number, or a new topic name. */
export type LeftoverPlacement = Map<string, { page: number } | { topic: string }>;
export type PlaceLeftovers = (mains: string[], leftovers: string[]) => Promise<{ placement: LeftoverPlacement; cost_usd: number | null }>;

// ---------- what the business offers ----------

/** Ways of working a business has to offer for the search to be its customer. */
export const SERVICE_MODES: ReadonlyArray<{ mode: string; phrases: string[] }> = Object.freeze([
  { mode: 'mobile', phrases: ['mobile', 'portable', 'traveling', 'travelling', 'on wheels'] },
  { mode: "at the customer's home", phrases: ['in home', 'in-home', 'at home', 'home service', 'house call', 'house calls', 'comes to you', 'come to you', 'come to your', 'comes to your', 'to your house', 'to your home', 'door to door', 'to your door'] },
  { mode: 'self-service', phrases: ['self service', 'self-service', 'self serve', 'self wash', 'self-wash', 'self grooming', 'self groom', 'diy', 'do it yourself'] },
]);

/** The ways of working a keyword asks for that the business never mentions (none without a business). */
export function modesNotOffered(keyword: string, business: BusinessContext | null | undefined): string[] {
  if (!business) return [];
  const text = ` ${[business.niche, business.business_type, business.services, business.description].filter(Boolean).join(' ').toLowerCase()} `;
  const k = ` ${keyword.toLowerCase()} `;
  return SERVICE_MODES.filter((m) => m.phrases.some((p) => k.includes(` ${p} `)) && !m.phrases.some((p) => text.includes(p))).map((m) => m.mode);
}

// ---------- the plan ----------

export interface PlanPage {
  page_type: PageType;
  main_keyword: string;
  supporting: string[];
  demand_label: DemandLabel;
  /** Searches a month across the service area (estimate where Google is too coarse). Never shown as a number to users. */
  demand: number;
  /** True when at least one keyword had a real figure (> Google's smallest buckets). */
  demand_measured: boolean;
  chance: number | null;
  score: number;
  score_parts: {
    demand: number; intent: number; chance: number; customer_value: number; adjustments: number; page_one?: PageOneEvidence | null; not_offered?: string[];
    /** Where the main keyword sits in the customer funnel (relevance V6). Absent with a keep/drop prompt. */
    funnel_stage?: RelevanceStage;
    /** How close the searcher is to hiring: the score's one intent weight (BUYING_STAGE_WEIGHT). */
    buying_stage?: BuyingStage;
    /** 1–5: this page's place in the plan's "Start here" list (startHere). Absent: not in it. */
    start_here?: number;
  };
  outline: string[];
  local_details: string[];
  /** The map pack firms, for the Google Business to-do (service pages). */
  map_firms: Array<{ name: string; rating: number | null; reviews: number | null }>;
  ai_summary: boolean;
  /** Whether page one was checked for this page (false: judged from the keywords). */
  checked: boolean;
}

export interface PlanArea {
  /** "Tampa, Florida and 2 more towns"; null nationwide. */
  label: string | null;
  /** For "in the area" and "another place" on page one. Null: nationwide or outside the US. */
  filter: PlaceFilterArea | null;
  /** Town and state names to mention in local articles. */
  town_names: string[];
  state_names: string[];
  /**
   * Towns the business has local proof for (normalised; planAreaFor: the business city and towns
   * its "Proof" names). Only these get a town page of their own (30 Dec 2026): another town's
   * searches join the page for the same need without the town. Absent: no town rule (old cases).
   */
  proof_towns?: string[];
}

export interface BuildPlanDeps {
  /** The page-one check (cached). Throws on failure; the page is then judged from its keywords. */
  check: (keyword: string) => Promise<SerpSignal>;
  place?: PlaceLeftovers;
  /** What the business does: a page asking for a way of working it never mentions is pushed down (modesNotOffered). */
  business?: BusinessContext | null;
  log?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Called with the pages known so far: hire pages first, then everything (the background run saves them). */
  onProgress?: (pages: PlanPage[], stage: 'hire' | 'done') => Promise<void> | void;
}

export interface BuiltPlan {
  pages: PlanPage[];
  checks: number;
  check_failures: number;
  grouping: 'model' | 'words' | 'none';
  ai_cost_usd: number | null;
  /** Searches naming a firm Google shows in this area's map, left out of every page (admin view). */
  competitor_drops: Array<{ keyword: string; firm: string }>;
  /** Town pages not suggested: no local proof for the town (their searches stay in the full list). */
  town_pages_held: Array<{ keyword: string; towns: string[] }>;
}

const HIRE_INTENTS = new Set(['commercial', 'transactional']);

function demandOf(item: FinderItem): number {
  const v = item.estimated_demand ?? item.volume_used ?? item.local_volume ?? null;
  return v && v > 0 ? v : 0;
}

function concurrency<T, R>(xs: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let i = 0;
  const worker = async () => {
    for (;;) {
      const at = i++;
      if (at >= xs.length) return;
      out[at] = await fn(xs[at]);
    }
  };
  return Promise.all(Array.from({ length: Math.min(n, xs.length) }, worker)).then(() => out);
}

const NEAR_ME_RE = /\bnear me\b/i;

/**
 * A search by someone ready to hire: Google's commercial or transactional intent, the relevance
 * check's bottom of the funnel, or "near me". Never a question: "how much does a plumber cost" is
 * answered by an article that links to the service page.
 */
export function isHireSearch(i: Pick<FinderItem, 'keyword' | 'intent' | 'relevance'>): boolean {
  if (QUESTION_RE.test(i.keyword)) return false;
  return (!!i.intent && HIRE_INTENTS.has(i.intent)) || i.relevance?.stage === 'bottom' || NEAR_ME_RE.test(i.keyword);
}

/**
 * The page type, by what the searcher wants (30 Dec 2026). A hire search is a service page with or
 * without Google's map: small towns and some trades show none, and the searcher still wants to hire.
 * The map supports a search whose words do not settle it (not a question, not "weighing it up", not
 * the wider topic). Products on page one still mean skip (sellsProducts); the wider topic is never a
 * service page. Articles: local when 3+ results are about the area (checked) or a place is named (unchecked).
 */
export function pageTypeFor(
  main: FinderItem,
  all: FinderItem[],
  signal: SerpSignal | null,
  google: PageType | null,
  localResults: number | null,
): PageType {
  if (google === 'skip') return 'skip';
  const stage = main.relevance?.stage;
  const top = stage === 'top';
  const asks = QUESTION_RE.test(main.keyword);
  // The main decides; a main Google gave no intent for is read from its page's other searches.
  const hire = !top && (isHireSearch(main) || (!main.intent && !asks && all.some(isHireSearch)));
  if (hire) return 'service';
  if (signal?.has_local_pack && !asks && !top && stage !== 'middle') return 'service';
  const local = localResults !== null ? localResults >= PLAN_DEFAULTS.localResults : all.some((i) => placesInKeyword(i.keyword).length > 0);
  return local ? 'local_article' : 'wider_article';
}

/** How close the page's reader is to hiring (the score's one intent weight). */
export function buyingStage(page_type: PageType, funnel: RelevanceStage | undefined): BuyingStage {
  if (page_type === 'service') return 'hire';
  if (funnel === 'top') return 'learn';
  if (funnel === 'middle' || funnel === 'bottom' || page_type === 'local_article') return 'compare';
  return 'learn';
}

const STAGE_ORDER: Readonly<Record<BuyingStage, number>> = Object.freeze({ hire: 0, compare: 1, learn: 2 });
const tenth = (x: number | null | undefined) => Math.round((x ?? 0) * 10);

/**
 * "Start here" (30 Dec 2026): the 3–5 pages to write first. Only pages checked on Google, never a
 * skipped page or a way of working the business does not offer. Ranked by buying stage, then chance,
 * then customer value (each to one decimal, so near-equal figures tie), and search volume only on a
 * tie. A page searched fewer than START_HERE.minDemand times a month joins only when fewer than
 * START_HERE.min pages pass, so an easy page nobody searches never leads the list.
 * Returns the chosen pages' main keywords, first to write first.
 */
export function startHere(pages: PlanPage[]): string[] {
  const eligible = pages.filter((p) => p.checked && p.page_type !== 'skip' && !p.score_parts.not_offered?.length);
  const stage = (p: PlanPage) => STAGE_ORDER[p.score_parts.buying_stage ?? buyingStage(p.page_type, p.score_parts.funnel_stage)];
  const ordered = [...eligible].sort(
    (a, b) => stage(a) - stage(b) || tenth(b.chance) - tenth(a.chance) || tenth(b.score_parts.customer_value) - tenth(a.score_parts.customer_value) || b.demand - a.demand,
  );
  const pick = ordered.filter((p) => p.demand >= START_HERE.minDemand).slice(0, START_HERE.max);
  for (const p of ordered) {
    if (pick.length >= START_HERE.min) break;
    if (!pick.includes(p)) pick.push(p);
  }
  return pick.map((p) => p.main_keyword);
}

/** Pure scoring of one page from its keywords and (when checked) its page one. */
export function scorePage(
  main: FinderItem,
  members: FinderItem[],
  signal: SerpSignal | null,
  area: PlanArea,
  cpcMax: number,
  env: NodeJS.ProcessEnv = process.env,
  business: BusinessContext | null = null,
): PlanPage {
  const inAreaWords = new Set([...area.town_names, ...area.state_names].map((n) => normalizePlace(n)).filter(Boolean));
  const inArea = (text: string) => {
    if (!inAreaWords.size) return false;
    const t = ` ${normalizePlace(text)} `;
    return [...inAreaWords].some((w) => t.includes(` ${w} `));
  };
  const placeFilter = area.filter ? createPlaceFilter(area.filter) : null;
  const otherPlace = (text: string) => !!placeFilter && placeFilter(text, 'commercial').drop;

  const all = [main, ...members];
  let chance: number | null = null;
  let page_one: PageOneEvidence | null = null;
  let localResults: number | null = null;
  let google: PageType | null = null;
  if (signal) {
    const p = readPageOne(signal, inArea, otherPlace);
    google = p.page_type;
    chance = p.chance;
    localResults = p.local_results;
    page_one = {
      keyword: main.keyword,
      map_pack: !!signal.has_local_pack,
      shopping_units: signal.shopping_units,
      ai_overview: !!signal.has_ai_overview,
      local_results: p.local_results,
      beatable: p.beatable,
      hard: p.hard,
      top: p.top,
    };
  }
  const funnel_stage = main.relevance?.stage;
  const page_type = pageTypeFor(main, all, signal, google, localResults);

  const demandRaw = all.reduce((s, i) => s + demandOf(i), 0);
  const measured = all.some((i) => (i.volume_used ?? 0) > 20 || (i.demand_source === 'town' && (i.estimated_demand ?? 0) > 20));
  const demand = demandRaw > 0 ? demandRaw : PLAN_DEFAULTS.longTailDemand;
  const cpc = Math.max(...all.map((i) => i.cpc ?? 0));
  const customer_value = cpcMax > 0 ? Math.max(MIN_CUSTOMER_VALUE, cpc / cpcMax) : 1;
  let adjustments = 1;
  if (signal?.has_local_pack) adjustments *= ADJUST.map;
  // "mobile grooming" for a salon: kept in the plan, ranked after the services the business does offer (rank()).
  const not_offered = modesNotOffered(main.keyword, business);
  const buying_stage = buyingStage(page_type, funnel_stage);
  const intent = page_type === 'skip' ? 0 : BUYING_STAGE_WEIGHT[buying_stage];
  // Unchecked pages: a cautious middle chance, so they never outrank a checked page that looks open.
  const chanceUsed = chance ?? 0.3;
  const score = Number((demand * intent * chanceUsed * customer_value * adjustments).toFixed(4));

  const t = labelThresholds(env);
  let demand_label: DemandLabel;
  if (demandRaw >= t.proven) demand_label = 'Proven';
  else if (demandRaw >= t.steady) demand_label = 'Steady';
  else demand_label = chanceUsed >= t.easyChance ? 'Niche, easy win' : 'Niche';

  // Outline: Google's own questions first, then the page's question keywords.
  const seen = new Set<string>();
  const outline: string[] = [];
  const push = (q: string) => {
    const k = normalizePlace(q);
    if (!k || seen.has(k) || outline.length >= 8) return;
    seen.add(k);
    outline.push(q.endsWith('?') ? q : QUESTION_RE.test(q) ? `${q[0].toUpperCase()}${q.slice(1)}?` : q);
  };
  for (const q of signal?.questions ?? []) push(q);
  for (const i of all) if (QUESTION_RE.test(i.keyword)) push(i.keyword);

  const local_details: string[] = [];
  if (page_type === 'service' || page_type === 'local_article') {
    if (area.label) local_details.push(`Name the area: ${area.label}`);
    if (area.town_names.length) local_details.push(`Prices and examples from ${area.town_names.slice(0, 3).join(', ')}`);
    if (area.state_names.length) local_details.push(`${area.state_names.join(' and ')} rules, licences or permits that apply`);
    local_details.push('Local weather, seasons or housing that change the job');
  }
  if (page_type === 'service') local_details.push('Link to this page from every article in the plan');

  return {
    page_type,
    main_keyword: main.keyword,
    supporting: members.map((m) => m.keyword).slice(0, PLAN_DEFAULTS.maxSupporting),
    demand_label,
    demand: Math.round(demandRaw),
    demand_measured: measured,
    chance,
    score,
    score_parts: { demand, intent, chance: chanceUsed, customer_value: Number(customer_value.toFixed(3)), adjustments: Number(adjustments.toFixed(4)), page_one, ...(not_offered.length ? { not_offered } : {}), ...(funnel_stage ? { funnel_stage } : {}), buying_stage },
    outline,
    local_details,
    map_firms: page_type === 'service' ? (signal?.local_pack ?? []).slice(0, 3) : [],
    ai_summary: !!signal?.has_ai_overview,
    checked: !!signal,
  };
}

/**
 * Steps 4–7 for one Finder result. Page-one checks run hire keywords first, so the service pages
 * can be shown (onProgress 'hire') while the articles are still being checked.
 */
export async function buildPlan(result: FinderResult, area: PlanArea, deps: BuildPlanDeps, ignoreWords: ReadonlySet<string> = new Set()): Promise<BuiltPlan> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const env = deps.env ?? process.env;
  // Near-me searches are hire searches: they belong to the service pages.
  // The Finder's own order is the starting order (it already folds in the estimate).
  const pool = [...result.items, ...result.near_me].filter((i) => i.light !== 'red' || i.is_seed || i.long_tail);
  const byKeyword = new Map(pool.map((i) => [i.keyword, i]));
  const cpcMax = Math.max(0, ...pool.map((i) => i.cpc ?? 0));

  // Candidates come from the pool: a red keyword is in no page, so it is never a page's main
  // (a group made of one had no main and crashed the merge below, benchmark 27 Dec 2026).
  const mains = result.items.filter((i) => byKeyword.has(i.keyword)).slice(0, PLAN_DEFAULTS.mainCandidates);
  const hireFirst = [...mains.filter((i) => i.intent && HIRE_INTENTS.has(i.intent)), ...mains.filter((i) => !(i.intent && HIRE_INTENTS.has(i.intent)))];
  const business = deps.business ?? null;

  const signals = new Map<string, SerpSignal>();
  let checks = 0;
  let failures = 0;
  const tried = new Set<string>();
  const checkOne = async (k: string) => {
    // Once per keyword: a failed check is not paid for again.
    if (tried.has(k) || checks >= PLAN_DEFAULTS.maxChecks) return;
    tried.add(k);
    checks += 1;
    try {
      signals.set(k, await deps.check(k));
    } catch (err) {
      failures += 1;
      log(`[keyword-plan] page-one check failed for "${k}": ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const topPagesOf = (k: string) => (signals.get(k)?.top ?? []).map(resultKey);

  // The firms Google shows in this area's map are the business's real competitors: a search for
  // one of them by name is not a page to write (keyword-clean.ts, createCompetitorMatcher). The
  // list grows with every check, so it is rebuilt each time pages are put together.
  const competitorDrops = new Map<string, string>();
  const competitor = () => createCompetitorMatcher([...signals.values()].flatMap((sg) => (sg.local_pack ?? []).map((f) => f.name)), ignoreWords);
  const notCompetitor = (match: (k: string) => string | null) => (i: FinderItem) => {
    if (i.is_seed) return true;
    const firm = match(i.keyword);
    if (firm) competitorDrops.set(i.keyword, firm);
    return !firm;
  };

  const figureOf = (i: FinderItem) => i.estimated_demand ?? i.volume_used ?? i.national_volume ?? 0;
  const searchedFor = (i: FinderItem) => figureOf(i) > 0;
  const orderIndex = new Map(pool.map((i, n) => [i.keyword, n]));
  const byOrder = (a: string, b: string) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0);

  /** A page's main: the seed when the page has it, else the keyword the page was built around (its first: groups keep their anchor first). */
  const mainOf = (items: FinderItem[]): FinderItem | undefined => {
    const seed = items.find((i) => i.is_seed);
    // A widened search (keyword-finder.service.ts, widen_thin_seed) means nobody searches the seed as
    // worded: its page is built around the most searched wording on it, and the seed supports it.
    if (seed && result.widened && !searchedFor(seed)) {
      const best = items.filter(searchedFor).sort((a, b) => figureOf(b) - figureOf(a))[0];
      if (best) return best;
    }
    const main = seed ?? items[0];
    // A page is about a town only when the business can prove it works there: else its main is the
    // page's first search that names no such town.
    if (main && unprovenTowns(main.keyword).length) return items.find((i) => !unprovenTowns(i.keyword).length) ?? main;
    return main;
  };
  const modeKind = (k: string) => modesNotOffered(k, business).join(',');
  // Change 6 (30 Dec 2026): a town page only where the business has local proof for the town.
  const proof = area.proof_towns ? new Set(area.proof_towns.map((t) => normalizePlace(t))) : null;
  const unprovenCache = new Map<string, string[]>();
  const unprovenTowns = (k: string): string[] => {
    if (!proof) return [];
    let t = unprovenCache.get(k);
    if (!t) {
      t = placesInKeyword(k, ignoreWords).filter((m) => m.kind === 'town' && !proof.has(m.text)).map((m) => m.text);
      unprovenCache.set(k, t);
    }
    return t;
  };
  const townsHeld = new Map<string, string[]>();
  /**
   * Keywords of different kinds never share a page, whatever page one shows: a way of working the
   * business does not offer and one it does. (A question and a price search Google answers alike
   * are one page; only words never put a question on a service page.)
   */
  // The top of the funnel (the wider topic, other providers) never shares a page with the
  // business's own searches either: "interview tips" is not a support of "college interview prep".
  const isTopOfFunnel = (k: string) => byKeyword.get(k)?.relevance?.stage === 'top';
  const kindOf = (k: string) => `${modesNotOffered(k, business).join(',')}${isTopOfFunnel(k) ? '|top' : ''}`;

  /** Keyword groups → scored pages, best first: at most maxPages, keeping up to minArticles articles when there are any. */
  const rank = (groups: string[][]): Array<{ group: string[]; page: PlanPage }> => {
    const keep = notCompetitor(competitor());
    const built = groups.flatMap((g) => {
      const items = g.map((k) => byKeyword.get(k)).filter((x): x is FinderItem => !!x).filter(keep);
      if (!items.length) return [];
      const main = mainOf(items)!;
      // Every search on it names a town without local proof: not suggested (kept in the full list).
      const towns = unprovenTowns(main.keyword);
      if (towns.length) {
        townsHeld.set(main.keyword, towns);
        return [];
      }
      const members = items.filter((i) => i !== main);
      const signal = signals.get(main.keyword) ?? null;
      return [{ group: g, page: scorePage(main, members, signal, area, cpcMax, env, business) }];
    });
    // Services the business offers first; a way of working it never mentions only after all of them.
    const notOffered = (b: { page: PlanPage }) => (b.page.score_parts.not_offered?.length ? 1 : 0);
    // Top-of-funnel pages after the rest, as modes not offered are: they stay in the plan, below.
    const topOfFunnel = (b: { page: PlanPage }) => (b.page.score_parts.funnel_stage === 'top' ? 1 : 0);
    const byScore = (a: { page: PlanPage }, b: { page: PlanPage }) => notOffered(a) - notOffered(b) || topOfFunnel(a) - topOfFunnel(b) || b.page.score - a.page.score;
    const ok = built.filter((b) => b.page.page_type !== 'skip').sort(byScore);
    const top = ok.slice(0, PLAN_DEFAULTS.maxPages);
    const isArticle = (b: { page: PlanPage }) => b.page.page_type === 'local_article' || b.page.page_type === 'wider_article';
    const spare = ok.slice(PLAN_DEFAULTS.maxPages).filter(isArticle);
    let articles = top.filter(isArticle).length;
    while (articles < PLAN_DEFAULTS.minArticles && spare.length) {
      const at = top.map(isArticle).lastIndexOf(false);
      if (at < 0) break;
      top.splice(at, 1);
      top.push(spare.shift()!);
      articles += 1;
    }
    return top.sort(byScore);
  };

  // ---- hire keywords first ----
  const hireMains = hireFirst.filter((i) => i.intent && HIRE_INTENTS.has(i.intent));
  await concurrency(hireMains, 3, (i) => checkOne(i.keyword));
  if (deps.onProgress && hireMains.length) {
    const hireGroups = clusterBySharedResults(hireMains.map((i) => i.keyword).filter((k) => signals.has(k)).sort(byOrder), topPagesOf, PLAN_DEFAULTS.sharedResults, kindOf);
    const early = rank(hireGroups).map((b) => b.page).filter((p) => p.page_type === 'service');
    if (early.length) await deps.onProgress(early, 'hire');
  }

  // ---- the other main candidates ----
  const otherMains = hireFirst.filter((i) => !(i.intent && HIRE_INTENTS.has(i.intent)));
  await concurrency(otherMains, 3, (i) => checkOne(i.keyword));

  // Checked mains sharing page one with a group's main are one page. A main whose check failed is placed like any other keyword below.
  const work: string[][] = clusterBySharedResults(hireFirst.map((i) => i.keyword).filter((k) => signals.has(k)).sort(byOrder), topPagesOf, PLAN_DEFAULTS.sharedResults, kindOf);

  // ---- everything else: placed by the model in batches, or by shared words ----
  const inGroups = new Set(work.flat());
  const allLeftovers = pool.map((i) => i.keyword).filter((k) => !inGroups.has(k));
  const leftovers = allLeftovers.slice(0, PLAN_DEFAULTS.modelPlaced);
  const tail = allLeftovers.slice(PLAN_DEFAULTS.modelPlaced);
  let grouping: BuiltPlan['grouping'] = leftovers.length ? 'words' : 'none';
  let aiCost: number | null = 0;

  const byWords = (batch: string[], fresh: boolean) => {
    const w = placeByWords(work.map((g) => g[0]), batch, ignoreWords);
    for (const [k, gi] of w.assigned) work[gi].push(k);
    if (fresh) work.push(...w.fresh);
  };

  const topicAt = new Map<string, number>();
  if (deps.place && leftovers.length) {
    // Batches, each told the pages so far (the new ones too): one long answer was the call most likely to fail.
    let placedBatches = 0;
    for (let at = 0; at < leftovers.length; at += PLAN_DEFAULTS.placeBatch) {
      const batch = leftovers.slice(at, at + PLAN_DEFAULTS.placeBatch);
      try {
        const r = await deps.place(work.map((g) => g[0]), batch);
        aiCost = aiCost === null || r.cost_usd === null ? null : aiCost + r.cost_usd;
        const unplaced: string[] = [];
        for (const k of batch) {
          const p = r.placement.get(k);
          if (p && 'page' in p && p.page >= 0 && p.page < work.length) work[p.page].push(k);
          else if (p && 'topic' in p) {
            const topic = normalizePlace(p.topic) || k;
            let gi = topicAt.get(topic);
            if (gi === undefined) {
              gi = work.length;
              work.push([]);
              topicAt.set(topic, gi);
            }
            work[gi].push(k);
          } else unplaced.push(k);
        }
        if (unplaced.length) byWords(unplaced, true);
        placedBatches += 1;
      } catch (err) {
        log(`[keyword-plan] grouping by the model failed for keywords ${at + 1}–${at + batch.length}, grouping by words: ${err instanceof Error ? err.message : String(err)}`);
        byWords(batch, true);
      }
    }
    if (placedBatches) grouping = 'model';
  } else if (leftovers.length) byWords(leftovers, true);
  // The long tail: onto an existing page by shared words, or left to the full list.
  if (tail.length) byWords(tail, false);

  // A page the model made is about its most general search ("dog haircut", not "yorkie hair"): fewest need words, then the Finder's order.
  const generic = (k: string) => needKey(k, ignoreWords).split(' ').filter((w) => w && w !== '?' && w !== '$').length;
  for (const gi of topicAt.values()) work[gi].sort((a, b) => generic(a) - generic(b) || byOrder(a, b));
  // The seed anchors the page it is on.
  for (const g of work) {
    const at = g.findIndex((k) => byKeyword.get(k)?.is_seed);
    if (at > 0) g.unshift(...g.splice(at, 1));
  }
  // A way of working the business does not offer is never on the same page as one it does
  // (whoever grouped them), and each such way of working is one page: "mobile grooming" for a salon
  // is one suggestion, not five. Mobile and at the customer's home are one need to the customer
  // (the business comes to them), so they share that page.
  const byMode = new Map<string, string[]>();
  const pageOfMode = (k: string) => {
    const modes = modesNotOffered(k, business);
    return modes.some((m) => m !== 'self-service') ? 'comes to the customer' : modes[0] ?? '';
  };
  const split = work.flatMap((g) => {
    const offered: string[] = [];
    for (const k of g) {
      const kind = pageOfMode(k);
      if (!kind) offered.push(k);
      else byMode.set(kind, [...(byMode.get(kind) ?? []), k]);
    }
    return offered.length ? [offered] : [];
  });
  for (const g of byMode.values()) split.push(g.sort(byOrder));
  // Whoever grouped them, the top of the funnel leaves the business's own pages for a page of its own.
  const funnelSplit = split.flatMap((g) => {
    const own = g.filter((k) => !isTopOfFunnel(k));
    const top = g.filter(isTopOfFunnel);
    return own.length && top.length ? [own, top] : [g];
  });

  // ---- one page per need ----
  const shared = (a: string, b: string) => {
    const x = new Set(topPagesOf(a).filter(Boolean));
    return topPagesOf(b).filter((p) => p && x.has(p)).length;
  };
  // A town without local proof is the same need as the page without it, whatever page one shows.
  const apart = (a: string, b: string) =>
    isTopOfFunnel(a) !== isTopOfFunnel(b) ||
    (!unprovenTowns(a).length && !unprovenTowns(b).length && signals.has(a) && signals.has(b) && shared(a, b) < PLAN_DEFAULTS.apartBelow);
  let groups = mergeByNeed(funnelSplit.filter((g) => g.length), byOrder, ignoreWords, apart);

  // ---- page-one checks for the pages the plan will show, best first, while the budget lasts ----
  for (;;) {
    if (checks >= PLAN_DEFAULTS.maxChecks) break;
    const todo = rank(groups).map((b) => b.page.main_keyword).filter((k) => !tried.has(k)).slice(0, 3);
    if (!todo.length) break;
    await concurrency(todo, 3, checkOne);
    // Pages whose mains Google answers with the same results are one page.
    groups = mergeBySharedResults(groups, (g) => mainOf(g.map((k) => byKeyword.get(k)).filter((x): x is FinderItem => !!x))?.keyword ?? g[0], signals, byOrder, kindOf);
  }

  const pages = rank(groups).map((b) => b.page);
  const first = startHere(pages);
  for (const p of pages) {
    const at = first.indexOf(p.main_keyword);
    if (at >= 0) p.score_parts.start_here = at + 1;
  }

  if (deps.onProgress) await deps.onProgress(pages, 'done');
  log(`[keyword-plan] pages=${pages.length} checks=${checks} failed=${failures} grouping=${grouping} competitor_drops=${competitorDrops.size} town_pages_held=${townsHeld.size} start_here=${first.length}`);
  return {
    pages, checks, check_failures: failures, grouping, ai_cost_usd: aiCost,
    competitor_drops: [...competitorDrops].map(([keyword, firm]) => ({ keyword, firm })),
    town_pages_held: [...townsHeld].filter(([k]) => !pages.some((p) => p.main_keyword === k)).map(([keyword, towns]) => ({ keyword, towns })),
  };
}

/**
 * Groups whose main keywords ask for the same need are one group; the earlier group's anchor stays first.
 * `apart(a, b)` true: page one shows the two are different (both checked, few shared results), so
 * the words are overruled and they stay two pages.
 */
export function mergeByNeed(groups: string[][], byOrder: (a: string, b: string) => number, ignore: ReadonlySet<string> = new Set(), apart: (a: string, b: string) => boolean = () => false): string[][] {
  // Each group keeps its anchor (first keyword) first; groups are taken in their anchors' order.
  const sorted = groups.map((g) => [...g]).sort((a, b) => byOrder(a[0], b[0]));
  const out: string[][] = [];
  const at = new Map<string, number[]>();
  for (const g of sorted) {
    const key = needKey(g[0], ignore);
    const same = (at.get(key) ?? []).find((i) => !apart(out[i][0], g[0]));
    if (same === undefined) {
      at.set(key, [...(at.get(key) ?? []), out.length]);
      out.push(g);
    } else out[same].push(...g);
  }
  return out;
}

/** Groups whose mains share PLAN_DEFAULTS.sharedResults page-one results (both checked) join the earlier group. */
export function mergeBySharedResults(
  groups: string[][],
  mainOf: (g: string[]) => string,
  signals: ReadonlyMap<string, SerpSignal>,
  byOrder: (a: string, b: string) => number,
  kindOf: (k: string) => string = () => '',
): string[][] {
  const mains = groups.map(mainOf);
  const keyed = mains.filter((m) => signals.has(m));
  const clusters = clusterBySharedResults(keyed, (k) => (signals.get(k)?.top ?? []).map(resultKey), PLAN_DEFAULTS.sharedResults, kindOf);
  const into = new Map<string, string>();
  for (const c of clusters) for (const m of c.slice(1)) into.set(m, c[0]);
  // The target group first, so its anchor stays first.
  const out = new Map<string, string[]>();
  groups.forEach((g, i) => {
    if (!into.has(mains[i])) out.set(mains[i], [...g]);
  });
  groups.forEach((g, i) => {
    const target = into.get(mains[i]);
    if (target) out.get(target)?.push(...g);
  });
  return [...out.values()];
}
