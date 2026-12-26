/**
 * The keyword plan (docs/KEYWORD_ALGORITHM.md, steps 4–7): the Finder's cleaned list turned into
 * pages to write, best first.
 *
 *   4. Group into pages. The best ~24 keywords ("main candidates") get a page-one check; two that
 *      share 3+ page-one results are one page. Every other keyword is placed by the model in one
 *      of those pages or a new one (one Haiku call); without the model, by shared words.
 *   5. Page one per page: mobile, from the business city. Page type from what Google shows
 *      (map → service page; 3+ results about the area → local article; else wider article;
 *      product carousels → skip). Chance = beatable results ÷ 10.
 *   6. Score = demand × intent × chance × customer value × adjustments.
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

// ---------- start values ----------

export const PLAN_DEFAULTS = Object.freeze({
  /** Keywords given their own page-one check before grouping. */
  mainCandidates: 24,
  /** Most page-one checks in one plan (main candidates + new groups' mains). */
  maxChecks: 40,
  /** Two keywords sharing this many page-one results are one page. */
  sharedResults: 3,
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
  /** Demand given to a keyword Google has no figure for: it exists, it is small. */
  longTailDemand: 5,
});

export const INTENT_WEIGHT = Object.freeze({ service: 1.0, local_article: 0.5, wider_article: 0.2, skip: 0 });
export const ADJUST = Object.freeze({ map: 1.2, aiAnsweredQuestion: 0.5 });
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
  if (signal.shopping_units > 0) page_type = 'skip';
  else if (signal.has_local_pack) page_type = 'service';
  else if (local >= (opts.localResults ?? PLAN_DEFAULTS.localResults)) page_type = 'local_article';
  else page_type = 'wider_article';
  // Fewer than ten results: the empty places are open.
  const open = Math.max(0, 10 - top.length);
  return { page_type, chance: Math.min(1, (beatable + open) / 10), local_results: local, beatable, hard, top: read };
}

// ---------- grouping ----------

/** Two checked keywords are one page when they share `min` page-one results. Union–find; order kept. */
export function clusterBySharedResults(keys: string[], pagesOf: (k: string) => string[], min = PLAN_DEFAULTS.sharedResults): string[][] {
  const parent = keys.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const sets = keys.map((k) => new Set(pagesOf(k).filter(Boolean)));
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      let shared = 0;
      for (const p of sets[i]) if (sets[j].has(p)) shared += 1;
      if (shared >= min) parent[find(j)] = find(i);
    }
  }
  const groups = new Map<number, string[]>();
  keys.forEach((k, i) => {
    const r = find(i);
    const g = groups.get(r) ?? [];
    g.push(k);
    groups.set(r, g);
  });
  return [...groups.values()];
}

const TOPIC_NOISE = new Set([
  'near', 'me', 'my', 'best', 'top', 'cheap', 'affordable', 'local', 'cost', 'costs', 'price', 'prices', 'how', 'much', 'what',
  'is', 'are', 'does', 'do', 'can', 'why', 'when', 'should', 'i', 'you', 'it', 'company', 'companies', 'service', 'services',
  'contractor', 'contractors', 'average', 'per', 'vs', 'or',
]);

/** Shared words, for placing a keyword without the model: the words that are not noise or places. */
export function topicWords(keyword: string, ignore: ReadonlySet<string> = new Set()): Set<string> {
  const placeWords = new Set(placesInKeyword(keyword).flatMap((m) => m.text.split(' ')));
  return new Set(
    variantKey(keyword)
      .split(' ')
      .filter((w) => w && !TOPIC_NOISE.has(w) && !placeWords.has(w) && !ignore.has(w)),
  );
}

/**
 * The no-model fallback: a keyword joins the page whose main keyword's topic words it contains
 * all of (the most specific such page); otherwise pages are made from keywords with the same
 * topic words.
 */
export function placeByWords(mains: string[], leftovers: string[], ignore: ReadonlySet<string> = new Set()): { assigned: Map<string, number>; fresh: string[][] } {
  const mainWords = mains.map((m) => topicWords(m, ignore));
  const assigned = new Map<string, number>();
  const rest = new Map<string, string[]>();
  for (const k of leftovers) {
    const w = topicWords(k, ignore);
    let best = -1;
    let bestSize = 0;
    mainWords.forEach((mw, i) => {
      if (mw.size > 0 && [...mw].every((x) => w.has(x)) && mw.size > bestSize) {
        best = i;
        bestSize = mw.size;
      }
    });
    if (best >= 0) assigned.set(k, best);
    else {
      const key = [...w].sort().join(' ') || k;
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
  score_parts: { demand: number; intent: number; chance: number; customer_value: number; adjustments: number; page_one?: PageOneEvidence | null };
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
}

export interface BuildPlanDeps {
  /** The page-one check (cached). Throws on failure; the page is then judged from its keywords. */
  check: (keyword: string) => Promise<SerpSignal>;
  place?: PlaceLeftovers;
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
}

const QUESTION_RE = /^(how|what|why|when|where|which|who|can|does|do|is|are|should|will)\b/i;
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

/** Pure scoring of one page from its keywords and (when checked) its page one. */
export function scorePage(
  main: FinderItem,
  members: FinderItem[],
  signal: SerpSignal | null,
  area: PlanArea,
  cpcMax: number,
  env: NodeJS.ProcessEnv = process.env,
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
  let page_type: PageType;
  let chance: number | null = null;
  let page_one: PageOneEvidence | null = null;
  if (signal) {
    const p = readPageOne(signal, inArea, otherPlace);
    page_type = p.page_type;
    chance = p.chance;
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
  } else {
    // Not checked: judged from the keywords. Hire intent → service page; a place named → local.
    const hire = all.some((i) => i.intent && HIRE_INTENTS.has(i.intent));
    const local = all.some((i) => placesInKeyword(i.keyword).length > 0);
    page_type = hire ? 'service' : local ? 'local_article' : 'wider_article';
  }

  const demandRaw = all.reduce((s, i) => s + demandOf(i), 0);
  const measured = all.some((i) => (i.volume_used ?? 0) > 20 || (i.demand_source === 'town' && (i.estimated_demand ?? 0) > 20));
  const demand = demandRaw > 0 ? demandRaw : PLAN_DEFAULTS.longTailDemand;
  const cpc = Math.max(...all.map((i) => i.cpc ?? 0));
  const customer_value = cpcMax > 0 ? Math.max(MIN_CUSTOMER_VALUE, cpc / cpcMax) : 1;
  let adjustments = 1;
  if (signal?.has_local_pack) adjustments *= ADJUST.map;
  if (signal?.has_ai_overview && QUESTION_RE.test(main.keyword)) adjustments *= ADJUST.aiAnsweredQuestion;
  const intent = INTENT_WEIGHT[page_type];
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
    score_parts: { demand, intent, chance: chanceUsed, customer_value: Number(customer_value.toFixed(3)), adjustments, page_one },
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

  const mains = result.items.slice(0, PLAN_DEFAULTS.mainCandidates);
  const hireFirst = [...mains.filter((i) => i.intent && HIRE_INTENTS.has(i.intent)), ...mains.filter((i) => !(i.intent && HIRE_INTENTS.has(i.intent)))];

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

  const pagesFrom = (groups: string[][], extra: Map<number, FinderItem[]> = new Map()): PlanPage[] => {
    const keep = notCompetitor(competitor());
    return groups.flatMap((g, gi) => {
      const groupItems = g.map((k) => byKeyword.get(k)).filter((x): x is FinderItem => !!x);
      const items = [...groupItems, ...(extra.get(gi) ?? [])].filter(keep);
      if (!items.length) return [];
      const [main, ...members] = items;
      const signal = signals.get(main.keyword) ?? groupItems.map((i) => signals.get(i.keyword)).find(Boolean) ?? null;
      return [scorePage(main, members, signal, area, cpcMax, env)];
    });
  };

  const ordered = (pages: PlanPage[]) =>
    pages.filter((p) => p.page_type !== 'skip').sort((a, b) => b.score - a.score).slice(0, PLAN_DEFAULTS.maxPages);

  // ---- hire keywords first ----
  const hireMains = hireFirst.filter((i) => i.intent && HIRE_INTENTS.has(i.intent));
  await concurrency(hireMains, 3, (i) => checkOne(i.keyword));
  if (deps.onProgress && hireMains.length) {
    const hireGroups = clusterBySharedResults(hireMains.map((i) => i.keyword).filter((k) => signals.has(k)), (k) => (signals.get(k)?.top ?? []).map((t) => t.page ?? ''));
    const early = ordered(pagesFrom(hireGroups)).filter((p) => p.page_type === 'service');
    if (early.length) await deps.onProgress(early, 'hire');
  }

  // ---- the other main candidates ----
  const otherMains = hireFirst.filter((i) => !(i.intent && HIRE_INTENTS.has(i.intent)));
  await concurrency(otherMains, 3, (i) => checkOne(i.keyword));

  // A main whose check failed is placed like any other keyword below.
  const checkedMains = hireFirst.map((i) => i.keyword).filter((k) => signals.has(k));
  const groups = clusterBySharedResults(checkedMains, (k) => (signals.get(k)?.top ?? []).map((t) => t.page ?? ''));
  // A group's main is its best-ordered keyword (the Finder's order).
  const orderIndex = new Map(pool.map((i, n) => [i.keyword, n]));
  for (const g of groups) g.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));

  // ---- everything else: placed by the model, or by shared words ----
  const inGroups = new Set(groups.flat());
  const allLeftovers = pool.map((i) => i.keyword).filter((k) => !inGroups.has(k));
  const leftovers = allLeftovers.slice(0, PLAN_DEFAULTS.modelPlaced);
  const tail = allLeftovers.slice(PLAN_DEFAULTS.modelPlaced);
  const groupMains = groups.map((g) => g[0]);
  let grouping: BuiltPlan['grouping'] = leftovers.length ? 'words' : 'none';
  let aiCost: number | null = 0;
  const extra = new Map<number, FinderItem[]>();
  const freshGroups: string[][] = [];

  let placed = false;
  if (deps.place && leftovers.length) {
    try {
      const r = await deps.place(groupMains, leftovers);
      aiCost = r.cost_usd;
      const topics = new Map<string, string[]>();
      for (const k of leftovers) {
        const p = r.placement.get(k);
        if (p && 'page' in p && p.page >= 0 && p.page < groups.length) {
          const list = extra.get(p.page) ?? [];
          list.push(byKeyword.get(k)!);
          extra.set(p.page, list);
        } else {
          const topic = p && 'topic' in p ? normalizePlace(p.topic) || k : k;
          const g = topics.get(topic) ?? [];
          g.push(k);
          topics.set(topic, g);
        }
      }
      freshGroups.push(...topics.values());
      grouping = 'model';
      placed = true;
    } catch (err) {
      log(`[keyword-plan] grouping by the model failed, grouping by words: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!placed && leftovers.length) {
    const w = placeByWords(groupMains, leftovers, ignoreWords);
    for (const [k, gi] of w.assigned) {
      const list = extra.get(gi) ?? [];
      list.push(byKeyword.get(k)!);
      extra.set(gi, list);
    }
    freshGroups.push(...w.fresh);
  }
  // The long tail: onto an existing page by shared words, or left to the full list.
  if (tail.length) {
    const w = placeByWords(groupMains, tail, ignoreWords);
    for (const [k, gi] of w.assigned) {
      const list = extra.get(gi) ?? [];
      list.push(byKeyword.get(k)!);
      extra.set(gi, list);
    }
  }
  for (const g of freshGroups) g.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));

  // ---- one check for each new page's main, while the budget lasts ----
  freshGroups.sort((a, b) => (orderIndex.get(a[0]) ?? 0) - (orderIndex.get(b[0]) ?? 0));
  await concurrency(freshGroups, 3, (g) => checkOne(g[0]));

  const keepFresh = notCompetitor(competitor());
  const pages = ordered([...pagesFrom(groups, extra), ...freshGroups.flatMap((g) => {
    const all = g.map((k) => byKeyword.get(k)!).filter(Boolean);
    const items = all.filter(keepFresh);
    if (!items.length) return [];
    const signal = signals.get(items[0].keyword) ?? signals.get(all[0].keyword) ?? null;
    return [scorePage(items[0], items.slice(1), signal, area, cpcMax, env)];
  })]);

  if (deps.onProgress) await deps.onProgress(pages, 'done');
  log(`[keyword-plan] pages=${pages.length} checks=${checks} failed=${failures} grouping=${grouping} competitor_drops=${competitorDrops.size}`);
  return {
    pages, checks, check_failures: failures, grouping, ai_cost_usd: aiCost,
    competitor_drops: [...competitorDrops].map(([keyword, firm]) => ({ keyword, firm })),
  };
}
