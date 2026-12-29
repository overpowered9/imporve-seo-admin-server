/**
 * The Keyword Finder: one seed in, a ranked, scored, honestly-labelled keyword list out.
 *
 * WHY THIS REPLACES THE AI KEYWORD GENERATOR
 * The plugin's current tool asks gpt-4o to invent keyword strings, then looks up metrics for them.
 * On a real pull ("Leather Wallets") 14 of the 30 rows came back with no data in any column,
 * because a language model produces plausible English, not phrases people actually type. Discovery
 * here starts from DataForSEO's keyword database instead, so every row has numbers by construction
 * and "no data" becomes the rare exception rather than half the screen.
 *
 * WHAT COMES FROM WHERE, AND WHY IT CANNOT BE OTHERWISE
 *   difficulty  Labs only. Derived from the link profiles of the top 10 ORGANIC results.
 *   intent      Labs only. National classification.
 *   volume      Labs nationally; Google Ads when the user picked a town or state, because Labs
 *               supports countries only. Ad-auction fields on the Ads response are ignored.
 *
 * TWO MODES, one pipeline:
 *   list       — a bulk list to pick many from and hand to a bulk content project.
 *   recommend  — a short shortlist for one post, each row carrying the sentence that explains it.
 */
import type { DataForSeoCallResult, DataForSeoClient, DfsAdsSearchVolumeItem, DfsKeywordOverviewResult } from './dataforseo.client.js';
import { ADS_MAX_SEEDS_FOR_IDEAS, isAdsKeywordAcceptable } from './dataforseo.client.js';
import { normalizeKeyword, normalizeLanguageCode, type KeywordIntent } from './keyword-data.types.js';
import { normalizeDifficulty, normalizeIntent, normalizeVolume } from './normalize.js';
import { createFirmNameFilter, createPlaceFilter, ignoreWordsFor, mergeVariants, type PlaceFilterArea } from './keyword-clean.js';
import {
  SCORING_DEFAULTS,
  TRAFFIC_LIGHT_LABELS,
  evaluateScoreAndLight,
  type ScoringRules,
  type TrafficLight,
  type VolumeScope,
} from './keyword-scoring.js';
import { GEO_SUFFICIENCY, type GeoService, type GeoStep } from './keyword-geo.service.js';
import type { SerpSignal } from './serp-signal.service.js';
import { hasBusinessContext, stageWeight, type BusinessContext, type RelevanceRun, type RelevanceStage } from './keyword-relevance.js';
import { nearMeMatcher, NEAR_ME_TERMS_DEFAULT } from './keyword-near-me.js';
import { knownVolume } from './keyword-scoring.js';
import type { SuggestWordings } from './keyword-wordings.js';

export type FinderMode = 'list' | 'recommend';

/**
 * Whether to pay for the SERP check.
 *   off — Labs and Google Ads only. No SERP spend.
 *   top — check the highest-scoring rows after ranking. Bounded, so the cost of a search stays
 *         predictable however long the list is.
 */
export type SerpCheckMode = 'off' | 'top';

/**
 * A reported difficulty of exactly 0 is not evidence that a keyword is easy.
 *
 * Measured on live data (17 Nov 2026), two seeds, Labs related_keywords:
 *   "leather wallets"     23 of 37 rows scored exactly 0, including the head term itself at
 *                         27,100 searches/month. Every one of the 8 high-volume zeros was
 *                         transactional.
 *   "water heater repair" 11 of 32 rows scored 0, but only 1 above 1,000 searches. By intent:
 *                         transactional 83% zero, commercial 33%, informational 30%,
 *                         navigational 0%.
 *
 * The distribution is not a clean sentinel — genuine 1s, 2s and 3s exist alongside the zeros — so
 * 0 cannot simply be read as "missing". But it cannot be read as "trivial" either: "leather
 * wallets" (27,100) scored 0 while "best leather wallets" (1,600) scored 3, and a head term is
 * never easier than its own modifier. The pattern tracks shopping-dominated SERPs, where a score
 * derived from the link profiles of the top 10 organic pages has little organic material left to
 * work with.
 *
 * So 0 is treated as UNKNOWN for scoring. The consequence is deliberate: such a row can never be
 * coloured green off the back of a 0. It becomes a yellow when volume and intent are good, which
 * is the honest answer — there is demand, and we cannot tell you how hard it is. The paid SERP
 * check is what resolves exactly these rows.
 *
 * The reported value is kept on the item as difficulty_reported so nothing is hidden and the
 * rule can be revisited against more data.
 */
export function usableDifficulty(reported: number | null): number | null {
  return reported === 0 ? null : reported;
}

export const FINDER_DEFAULTS = Object.freeze({
  /** Rows returned. The Ads ladder prices per request, so a bigger list costs no more to localise. */
  limit: Object.freeze({ list: 100, recommend: 25 } satisfies Record<FinderMode, number>),
  /** Labs related_keywords depth: 1 returns up to 8, 2 up to 72, 3 up to 584, 4 up to 4,680. */
  depthForLimit: (limit: number) => (limit <= 60 ? 2 : limit <= 500 ? 3 : 4),
  /**
   * How many of the top rows the SERP check covers. Ten keeps an opt-in check at roughly four
   * cents a search (measured: $0.0035 per SERP call) rather than scaling with the list length.
   */
  serpTopN: 10,
  /**
   * Step 4: at most this many of Google's own ideas join the Labs list. Google returns 600 to 1,500;
   * the ones Google measures highest where the business is come first, then Google's own order.
   */
  maxIdeas: 100,
  /**
   * Hard ceiling for both modes. 100 is a product decision, not a provider one: Labs would serve
   * far more, but a list nobody will read through is not worth paying for, and the Google Ads
   * ladder prices per request either way. The caller chooses anything from 1 to this.
   */
  maxLimit: 100,
  /**
   * Keyword plans (26 Dec 2026): the list a plan works from is not cut to 100. Labs serves up to
   * 1,000 related keywords per call (billed per keyword returned, ~$0.0001 each), and every one of
   * Google's ideas is kept (the call that returns them costs the same either way). The relevance
   * check and the cleaning still decide what stays; this is only how much we look at.
   */
  planLimit: 1000,
  /** Labs keyword_overview takes at most 700 keywords per request. */
  overviewBatch: 700,
  /**
   * Keyword plans (28 Dec 2026): a search left with fewer usable keywords than this after the free
   * cleaning is widened once (see `widen_thin_seed`). Every working benchmark case returns hundreds.
   */
  widenBelow: 30,
  /**
   * At most this many keywords join from the widening, most searched first: they all go to the
   * relevance check (~$0.02 for 600 on Haiku), which decides. 200 let a listed service's
   * off-topic ideas (job interviews, by volume) take every place before the check (case 7B).
   */
  widenMax: 600,
  /** At most this many of the business's listed services are used as extra starting phrases. */
  widenServices: 5,
});

export interface FinderItem {
  keyword: string;
  /** True for the seed itself, which is always included even if Labs did not relate it to itself. */
  is_seed: boolean;
  /** Labs, always national. */
  national_volume: number | null;
  /** Google Ads at the level actually used. Null when no local level was asked for or none worked. */
  local_volume: number | null;
  /** The figure the score and the light were computed from. */
  volume_used: number | null;
  volume_scope: VolumeScope;
  /** What the score and the light were computed from. Null when unknown OR reported as 0. */
  keyword_difficulty: number | null;
  /** Exactly what DataForSEO said, including a 0 we decline to trust. */
  difficulty_reported: number | null;
  intent: KeywordIntent | null;
  opportunity_score: number | null;
  light: TrafficLight;
  light_label: string;
  /** What the first page of Google looks like. Null unless the SERP check ran for this row. */
  serp: SerpSignal | null;
  /** One sentence a non-technical owner can act on. */
  reason: string;
  /**
   * Change 3 / D5: no volume figure at the level used (missing, or a reported 0). Shown to users as
   * "Long-tail: fewer searches, ready to buy" and listed after the keywords with real volume.
   */
  long_tail: boolean;
  /** Change 1: the relevance check's judgement for this kept row (null when the check did not run). */
  relevance: { customer_search: boolean | null; reason: string; source: string; stage?: RelevanceStage } | null;
  /**
   * Searches a month across the whole service area, estimated (Nathan's rule, decided 21 Dec 2026).
   * Orders the list only: never shown to users as a number. Undefined when no estimate was asked for.
   */
  estimated_demand?: number | null;
  /** Where estimated_demand came from. */
  demand_source?: DemandSource | null;
  /** National cost per click (Labs), USD: what a customer from this search is worth to advertisers. */
  cpc?: number | null;
  /** Step 4: which list found it. "both" = Labs and Google's ideas. Undefined when the ideas were not asked for. */
  found_by?: 'labs' | 'google_ideas' | 'both';
  /** Step 3: the same search worded another way, merged into this row (same figures, same words). */
  variants?: string[];
  /** Found by widening a seed that led nowhere (`widen_thin_seed`), not by the seed itself. */
  widened?: true;
}

/** What widening a dead-end seed did (`widen_thin_seed`). */
export interface FinderWidening {
  /** Kept-before count that triggered it (usable keywords after the free cleaning). */
  usable_before: number;
  /** The starting phrases actually used: the business's services, and wordings with real search figures. */
  phrases: string[];
  /** Keywords that joined the list (before the relevance check). */
  added: number;
  /** DataForSEO spend of the widening (also inside cost_usd). */
  cost_usd: number;
}

/**
 * town              the business city's own figure (above Google's small buckets), plus the other
 *                   towns' share of the state figure
 * state_estimate    the town showed 0/10/20: state figure × (service-area population ÷ state population)
 * national_estimate the state showed nothing either: national figure × (area population ÷ US population)
 */
export type DemandSource = 'town' | 'state_estimate' | 'national_estimate';

/**
 * The people a towns service area covers (US Census, geo-data/us-places.ts), for the estimate.
 * other_towns_population = area_population − the business city's own.
 */
export interface AreaEstimateInput {
  area_population: number;
  other_towns_population: number;
  state_population: number;
  country_population: number;
}

/** Google's smallest monthly buckets: at or below this a town figure is too coarse to rank on (Nathan). */
export const SMALL_TOWN_FIGURE = 20;

/** Nathan's rule, with the national fallback (decided 21 Dec 2026). Pure: the figures in, the estimate out. */
export function estimateDemand(
  figures: { town: number | null; state: number | null; national: number | null },
  area: AreaEstimateInput,
): { demand: number | null; source: DemandSource | null } {
  const round = (n: number) => Math.round(n * 10) / 10;
  const share = (pop: number, of: number) => (of > 0 ? Math.max(0, pop) / of : 0);
  const town = figures.town ?? null;
  const state = figures.state !== null && figures.state > 0 ? figures.state : null;
  const national = figures.national !== null && figures.national > 0 ? figures.national : null;
  if (town !== null && town > SMALL_TOWN_FIGURE) {
    const others = state !== null ? state * share(area.other_towns_population, area.state_population) : 0;
    return { demand: round(town + others), source: 'town' };
  }
  if (state !== null) {
    return { demand: round(Math.max(town ?? 0, state * share(area.area_population, area.state_population))), source: 'state_estimate' };
  }
  if (national !== null) {
    return { demand: round(Math.max(town ?? 0, national * share(area.area_population, area.country_population))), source: 'national_estimate' };
  }
  return { demand: null, source: null };
}

/** Change 1: a keyword the relevance check dropped (or could not judge): admin only, never shown to users. */
export interface ExcludedItem {
  keyword: string;
  national_volume: number | null;
  keyword_difficulty: number | null;
  difficulty_reported: number | null;
  intent: KeywordIntent | null;
  relevance: { customer_search: boolean | null; reason: string; source: string };
  /**
   * Which step dropped it. relevance = the AI check (or could not be checked); other_place = it names
   * a town or state outside the service area; firm_name = a search for one named firm. Free steps
   * run first, so a keyword they drop is never sent to the AI check.
   */
  dropped_by: 'relevance' | 'other_place' | 'firm_name';
}

export interface FinderCostBreakdown {
  labs_related: number;
  labs_overview: number;
  ads_volume: number;
  serp_check: number;
  /** Step 4: Google's keyword ideas. */
  ads_ideas?: number;
}

export interface FinderResult {
  seed: string;
  mode: FinderMode;
  items: FinderItem[];
  /** The rung the volumes came from, or null when the figures are national. */
  level_used: GeoStep | null;
  country_location_code: number;
  /** Set when the level asked for was not the level used, or when local data failed entirely. */
  notice: string | null;
  /** What Google Ads was asked, rung by rung. Empty when no local level was requested. */
  geo_ladder: unknown[];
  keywords_without_data: number;
  /** How many rows the SERP check covered. 0 when it was off. */
  serp_checked: number;
  cost_usd: number;
  /** cost_usd split by step (DataForSEO only; the relevance check's model cost is under `relevance`). */
  cost_breakdown: FinderCostBreakdown;
  rules: ScoringRules;
  /** Change 1: what the relevance check did. ran=false when no business was given or no check is wired. */
  relevance: {
    ran: boolean; prompt_version: string | null; kept: number; dropped: number; unchecked: number; cached: number; cost_usd: number | null;
    /** Kept keywords by funnel stage (relevance V6). Absent when the prompt does not give stages. */
    stages?: Record<RelevanceStage, number>;
  };
  /** Change 1: dropped and unchecked keywords, for the admin view only. */
  excluded: ExcludedItem[];
  /** Step 3: what the free cleaning did (the drops are in `excluded`). */
  cleaned: { other_place: number; firm_name: number; variants_merged: number };
  /**
   * Change 4: relevant keywords that are "near me" searches (keyword-near-me.ts). Not post ideas:
   * users see them in one Google Business Profile tip; the admin sees them with their figures.
   * Never given the paid first-page check (D11).
   */
  near_me: FinderItem[];
  /** Set when the search was widened (keyword plans only); absent or null otherwise. */
  widened?: FinderWidening | null;
}

export interface FinderDeps {
  labs: DataForSeoClient;
  /** Only needed when a non-country location is asked for. */
  geo?: GeoService;
  /** Only needed when the SERP check is asked for. */
  serp?: {
    check: (p: { keyword: string; location_code: number; language_code?: string }) => Promise<{ signal: SerpSignal; cost_usd: number }>;
  };
  log?: (line: string) => void;
  /** Change 1: the relevance check (keyword-relevance.ts). Absent → every keyword is kept. */
  relevance?: (keywords: string[], ctx: BusinessContext) => Promise<RelevanceRun>;
  /** Change 4: the near-me word list when a call does not pass one (live: KEYWORD_FINDER_NEAR_ME_TERMS). */
  nearMeTerms?: readonly string[];
  /** Step 4: Google's keyword ideas (Google Ads keywords_for_keywords). Absent → Labs only. */
  ideas?: {
    adsKeywordsForKeywords: (p: { keywords: string[]; location_code: number; language_code: string }) => Promise<DataForSeoCallResult<DfsAdsSearchVolumeItem>>;
  };
  /** Keyword plans: everyday wordings of a dead-end seed (keyword-wordings.ts). Absent → services and the phrase search only. */
  wordings?: SuggestWordings;
}

export interface DiscoverParams {
  seed: string;
  /** ISO 3166-1 alpha-2 of the country, e.g. "us". */
  country_iso: string;
  /** The country's own Google location code, e.g. 2840. */
  country_location_code: number;
  /** A town or state code to localise volume to. Omit, or pass the country code, for national. */
  location_code?: number;
  /**
   * A service area of several states (keyword-service-area.ts): one Google Ads request each, figures
   * added up, no ladder. Takes the place of location_code when it has two or more codes.
   */
  location_codes?: number[];
  /** Where the first-page check runs from. Default: location_code, else the country. */
  serp_location_code?: number;
  /**
   * A towns service area's population (US). When given with a single town location_code, every kept
   * keyword gets estimated_demand, and the long-tail keywords are ordered by it. Costs one Google Ads
   * request at the state level unless the ladder already landed there.
   */
  area_estimate?: AreaEstimateInput;
  /**
   * Step 3: drop searches naming a town or state outside the service area (keyword-clean.ts).
   * US only; absent → nothing is dropped for its place.
   */
  place_filter?: PlaceFilterArea;
  /** Step 3: other firms' names (the map competitors, when known). Labs' navigational intent is used either way. */
  competitor_names?: string[];
  /**
   * Step 4: also ask Google for its own keyword ideas, at this location (the business city; the
   * first state for statewide; the country for nationwide). One Google Ads request, ~$0.09.
   */
  google_ideas?: { location_code: number };
  language_code?: string;
  mode?: FinderMode;
  limit?: number;
  /**
   * Keyword plans: allow a list up to FINDER_DEFAULTS.planLimit and keep every one of Google's
   * ideas (the Finder itself stays at maxLimit and maxIdeas).
   */
  large?: boolean;
  /** Default 'off'. The SERP check costs money, so it is never on by accident. */
  serp_check?: SerpCheckMode;
  rules?: ScoringRules;
  /** Change 1: niche and business type (plus services and description, D2) for the relevance check. */
  business?: BusinessContext;
  /** Change 4: the near-me word list. Default NEAR_ME_TERMS_DEFAULT; an empty list turns the split off. */
  near_me_terms?: readonly string[];
  /**
   * Keyword plans only (28 Dec 2026). When fewer than FINDER_DEFAULTS.widenBelow keywords survive the
   * free cleaning, look once more from the business's listed services, the everyday wordings of the
   * seed that have real search figures, and the searches containing the seed phrase. Everything found
   * goes through the same place, firm-name and relevance checks. Off for the plugin and admin Finder.
   */
  widen_thin_seed?: boolean;
}

/** The sentence under the traffic light. Plain words, no jargon, never implies data we lack. */
export function reasonFor(item: Omit<FinderItem, 'reason' | 'light_label' | 'long_tail' | 'relevance'>, levelName: string | null): string {
  // Seen on the page, so it outranks anything else we might say about the row.
  if (item.serp && !item.serp.article_viable) {
    return 'Google shows product listings for this search, so an article is unlikely to rank. Better suited to a product or service page.';
  }
  if (item.serp && item.serp.ugc_results >= 2) {
    return `Forum and social threads hold ${item.serp.ugc_results} of the top ${item.serp.organic_count} results, so a solid article has room here.`;
  }
  const where = item.volume_scope === 'local' && levelName ? ` in ${levelName}` : '';
  const vol = item.volume_used;
  const kd = item.keyword_difficulty;
  // A reported 0 is not "unknown because nothing came back"; it is a number we decline to trust.
  const unmeasurable = kd === null && item.difficulty_reported === 0;

  if (vol === null || vol === 0) {
    // D5: no figure at this level (missing or a reported 0) is long-tail, not "nobody searches".
    const kdPart = kd === null ? (unmeasurable ? ' Difficulty could not be measured (shop listings).' : ' Difficulty unknown.') : kd > SCORING_DEFAULTS.hardDifficulty ? ` Difficulty ${kd}: the first page is strong.` : ` Difficulty ${kd}.`;
    return `Long-tail: too few searches${where} for Google to report a figure.${kdPart}`;
  }
  const volPart = vol === null ? 'Search volume unknown' : `About ${vol.toLocaleString('en-US')} searches a month${where}`;
  if (unmeasurable) {
    return `${volPart}. How hard it is to rank for could not be measured — the first page is mostly shop listings, so check it before committing.`;
  }
  if (kd === null) {
    return `${volPart}, but how hard it is to rank for is unknown.`;
  }
  if (kd <= SCORING_DEFAULTS.easyDifficulty) {
    return `${volPart}, and the pages ranking for it are weak enough to beat.`;
  }
  if (kd <= SCORING_DEFAULTS.hardDifficulty) {
    return `${volPart}, with established pages to get past. Worth it with a strong article.`;
  }
  return `${volPart}, but the first page is dominated by strong sites.`;
}

export function createKeywordFinderService(deps: FinderDeps) {
  const { labs, geo, serp, relevance, nearMeTerms, ideas, wordings, log = (l: string) => console.log(l) } = deps;

  async function discover(params: DiscoverParams): Promise<FinderResult> {
    const mode: FinderMode = params.mode ?? 'list';
    const rules = params.rules ?? SCORING_DEFAULTS;
    const language = normalizeLanguageCode(params.language_code) || 'en';
    const seed = normalizeKeyword(params.seed);
    if (!seed) throw new Error('seed is required');

    const limit = Math.min(
      params.large ? FINDER_DEFAULTS.planLimit : FINDER_DEFAULTS.maxLimit,
      Math.max(1, params.limit ?? FINDER_DEFAULTS.limit[mode]),
    );
    const country = params.country_location_code;

    // ---- 1. Discovery and the seed itself, nationally. Labs cannot do better than a country. ----
    let cost = 0;
    const breakdown: FinderCostBreakdown = { labs_related: 0, labs_overview: 0, ads_volume: 0, serp_check: 0, ads_ideas: 0 };
    let aiCost: number | null = 0;
    // Two independent calls, and they are not equally important. related_keywords IS the product:
    // without it there is no list and nothing to show. keyword_overview only fills in the seed's
    // own row. So a failure of the second must not throw away the first — along with the money
    // already spent on it. Settled rather than all.
    // Step 4: Google's ideas, alongside (the slowest call, ~7 s, so it adds no waiting). A failure,
    // a rate limit included, leaves the Labs list as it was.
    const wantIdeas = !!(params.google_ideas && ideas && isAdsKeywordAcceptable(seed));
    const ideasPromise = wantIdeas
      ? ideas!.adsKeywordsForKeywords({ keywords: [seed], location_code: params.google_ideas!.location_code, language_code: language })
      : null;
    // If the search fails before the ideas are read, their own failure must not go unhandled.
    ideasPromise?.catch(() => {});
    const [relatedSettled, overviewSettled] = await Promise.allSettled([
      labs.relatedKeywords({
        keyword: seed,
        location_code: country,
        language_code: language,
        limit,
        depth: FINDER_DEFAULTS.depthForLimit(limit),
      }),
      labs.keywordOverview({ keywords: [seed], location_code: country, language_code: language }),
    ]);

    if (relatedSettled.status === 'rejected') throw relatedSettled.reason;
    const related = relatedSettled.value;
    cost += related.cost;
    breakdown.labs_related += related.cost;

    let overview = null as DataForSeoCallResult<DfsKeywordOverviewResult> | null;
    if (overviewSettled.status === 'fulfilled') {
      overview = overviewSettled.value;
      cost += overview.cost;
      breakdown.labs_overview += overview.cost;
    } else {
      const why = overviewSettled.reason;
      log(
        `[keyword-finder] seed lookup failed for "${seed}", continuing with the related list: ` +
          `${why instanceof Error ? why.message : String(why)}`,
      );
    }

    const national = new Map<string, { volume: number | null; difficulty: number | null; intent: KeywordIntent | null; cpc?: number | null }>();
    const order: string[] = [];

    const absorb = (keyword: unknown, kwData: { keyword_info?: unknown; keyword_properties?: unknown; search_intent_info?: unknown } | null) => {
      const k = normalizeKeyword(keyword);
      if (!k) return;
      const info = (kwData?.keyword_info ?? null) as { search_volume?: unknown; cpc?: unknown } | null;
      const props = (kwData?.keyword_properties ?? null) as { keyword_difficulty?: unknown } | null;
      const intentInfo = (kwData?.search_intent_info ?? null) as { main_intent?: unknown } | null;
      if (!national.has(k)) order.push(k);
      national.set(k, {
        volume: normalizeVolume(info?.search_volume),
        difficulty: normalizeDifficulty(props?.keyword_difficulty),
        intent: normalizeIntent(intentInfo?.main_intent),
        cpc: typeof info?.cpc === 'number' && Number.isFinite(info.cpc) && info.cpc >= 0 ? info.cpc : null,
      });
    };

    for (const r of overview?.result ?? []) {
      for (const item of r?.items ?? []) absorb(item?.keyword, item);
    }
    for (const r of related.result ?? []) {
      for (const item of r?.items ?? []) absorb(item?.keyword_data?.keyword, item?.keyword_data ?? null);
    }

    // The seed always appears, even when Labs knows nothing about it: its absence would read as a
    // bug to the user who just typed it.
    if (!national.has(seed)) {
      order.unshift(seed);
      national.set(seed, { volume: null, difficulty: null, intent: null });
    }

    const fromLabs = order.slice(0, limit);
    const candidates = [...fromLabs];
    const foundBy = new Map<string, 'labs' | 'google_ideas' | 'both'>();

    // ---- 1c. Step 4: Google's own ideas join the list, with Labs' figures fetched for them. ----
    if (ideasPromise) {
      const labsSet = new Set(fromLabs);
      for (const k of fromLabs) foundBy.set(k, 'labs');
      try {
        const got = await ideasPromise;
        cost += got.cost;
        breakdown.ads_ideas! += got.cost;
        const seen = new Set<string>();
        const fresh: Array<{ k: string; vol: number | null; at: number }> = [];
        let at = 0;
        for (const r of got.result ?? []) {
          const k = normalizeKeyword(r?.keyword);
          at += 1;
          if (!k || seen.has(k)) continue;
          seen.add(k);
          if (labsSet.has(k)) {
            foundBy.set(k, 'both');
            continue;
          }
          if (!isAdsKeywordAcceptable(k)) continue;
          fresh.push({ k, vol: normalizeVolume(r?.search_volume), at });
        }
        fresh.sort((a, b) => (b.vol ?? -1) - (a.vol ?? -1) || a.at - b.at);
        const added = (params.large ? fresh : fresh.slice(0, FINDER_DEFAULTS.maxIdeas)).map((x) => x.k);
        if (added.length) {
          try {
            for (let at = 0; at < added.length; at += FINDER_DEFAULTS.overviewBatch) {
              const ov = await labs.keywordOverview({ keywords: added.slice(at, at + FINDER_DEFAULTS.overviewBatch), location_code: country, language_code: language });
              cost += ov.cost;
              breakdown.labs_overview += ov.cost;
              for (const r of ov.result ?? []) for (const item of r?.items ?? []) absorb(item?.keyword, item);
            }
          } catch (err) {
            // Without Labs' figures the ideas still count: unmeasured nationally, priced locally below.
            log(`[keyword-finder] Labs figures for Google's ideas failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          for (const k of added) {
            if (!national.has(k)) national.set(k, { volume: null, difficulty: null, intent: null });
            if (!candidates.includes(k)) candidates.push(k);
            foundBy.set(k, 'google_ideas');
          }
        }
      } catch (err) {
        log(`[keyword-finder] Google's ideas failed, continuing with the Labs list: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // ---- 1b. Change 1: the relevance check, BEFORE any paid per-keyword lookup (D11). ----
    // Dropped and unchecked keywords leave the list (admin sees them in `excluded`) and are never
    // priced by Google Ads or checked on the first page.
    let relevanceRun: RelevanceRun | null = null;
    const excluded: ExcludedItem[] = [];
    const excludedRow = (k: string, by: ExcludedItem['dropped_by'], relevanceInfo: ExcludedItem['relevance']): ExcludedItem => {
      const nat = national.get(k) ?? { volume: null, difficulty: null, intent: null };
      return {
        keyword: k,
        national_volume: nat.volume,
        keyword_difficulty: usableDifficulty(nat.difficulty),
        difficulty_reported: nat.difficulty,
        intent: nat.intent,
        relevance: relevanceInfo,
        dropped_by: by,
      };
    };

    // ---- 1a. Step 3, the free part: another place, another firm. The seed always stays. ----
    const ignoreWords = ignoreWordsFor(seed, params.business?.niche, params.business?.business_type);
    const placeCheck = params.place_filter ? createPlaceFilter(params.place_filter, ignoreWords) : null;
    const firmCheck = createFirmNameFilter(params.competitor_names ?? [], ignoreWords);
    const cleaned = { other_place: 0, firm_name: 0, variants_merged: 0 };
    const clean: string[] = [];
    /** The free checks for one keyword; a drop is recorded in `excluded`. */
    const passesFree = (k: string): boolean => {
      const intent = national.get(k)?.intent ?? null;
      if (k !== seed && placeCheck) {
        const p = placeCheck(k, intent);
        if (p.drop) {
          cleaned.other_place += 1;
          excluded.push(excludedRow(k, 'other_place', { customer_search: false, reason: `Names a place outside the service area (${p.place})`, source: 'rule' }));
          return false;
        }
      }
      if (k !== seed) {
        const f = firmCheck(k, intent);
        if (f.drop) {
          cleaned.firm_name += 1;
          excluded.push(excludedRow(k, 'firm_name', { customer_search: false, reason: f.firm ? `Searches for one firm (${f.firm})` : 'Searches for one firm', source: 'rule' }));
          return false;
        }
      }
      return true;
    };
    for (const k of candidates) if (passesFree(k)) clean.push(k);

    // ---- 1a+. Keyword plans: a seed that leads nowhere is widened, once (widen_thin_seed). ----
    // Before the relevance check and the local figures, so both are spent on the widened list.
    // Nothing found here skips a check: every keyword goes through passesFree and the relevance check.
    let widened: FinderWidening | null = null;
    const widenedSet = new Set<string>();
    if (params.widen_thin_seed && clean.length < FINDER_DEFAULTS.widenBelow) {
      const before = cost;
      // A starting phrase passes the same free checks as a keyword: one naming another place or a
      // firm is never searched from.
      const usablePhrase = (k: string) => k !== seed && isAdsKeywordAcceptable(k) && !placeCheck?.(k, null).drop && !firmCheck(k, null).drop;
      const services = servicePhrases(params.business?.services).filter(usablePhrase).slice(0, FINDER_DEFAULTS.widenServices);
      let proposed: string[] = [];
      if (wordings && hasBusinessContext(params.business)) {
        try {
          const w = await wordings(seed, params.business!);
          if (w.cost_usd === null) aiCost = null;
          else if (aiCost !== null) aiCost += w.cost_usd;
          proposed = w.phrases.filter((k) => usablePhrase(k) && !services.includes(k));
        } catch (err) {
          log(`[keyword-finder] wordings for "${seed}" failed, widening without them: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Figures for the services and the proposed wordings: a wording without real searches is dropped.
      if (services.length || proposed.length) {
        try {
          const ov = await labs.keywordOverview({ keywords: [...services, ...proposed], location_code: country, language_code: language });
          cost += ov.cost;
          breakdown.labs_overview += ov.cost;
          for (const r of ov.result ?? []) for (const item of r?.items ?? []) absorb(item?.keyword, item);
        } catch (err) {
          log(`[keyword-finder] figures for the widening phrases failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const searched = (k: string) => (national.get(k)?.volume ?? 0) > 0;
      // Google's ideas start from the services as the business wrote them and the proposed wordings
      // people really search. A service like "interview preparation" also brings back other
      // people's searches (job interviews); the relevance check drops those, and the cap below is
      // wide enough that they cannot crowd out the business's own (case 7B, 28 Dec 2026).
      const phrases = [...services, ...proposed.filter(searched)];
      const found: Array<{ k: string; vol: number | null; by: 'labs' | 'google_ideas' }> = [...services, ...proposed].filter(searched).map((k) => ({ k, vol: national.get(k)?.volume ?? null, by: 'labs' as const }));
      if (ideas && phrases.length) {
        try {
          const got = await ideas.adsKeywordsForKeywords({ keywords: phrases.slice(0, ADS_MAX_SEEDS_FOR_IDEAS), location_code: params.google_ideas?.location_code ?? country, language_code: language });
          cost += got.cost;
          breakdown.ads_ideas! += got.cost;
          for (const r of got.result ?? []) {
            const k = normalizeKeyword(r?.keyword);
            if (k && isAdsKeywordAcceptable(k)) found.push({ k, vol: normalizeVolume(r?.search_volume), by: 'google_ideas' });
          }
        } catch (err) {
          log(`[keyword-finder] Google's ideas for the widening failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Searches containing the seed, and containing each shorter part of it ("college admissions"
      // for "college admissions consulting"): a plain lookup, the same every run, unlike the model's
      // wordings. On 28 Dec 2026 the seed itself had 28 such searches; "college admissions" had
      // 14,570, "college admissions counselor" (1,900 a month) among them.
      if (labs.keywordSuggestions) {
        const containing = [seed, ...seedParts(seed).filter(usablePhrase)];
        for (const phrase of containing) {
          try {
            const s = await labs.keywordSuggestions({ keyword: phrase, location_code: country, language_code: language, limit: phrase === seed ? 100 : 200 });
            cost += s.cost;
            breakdown.labs_related += s.cost;
            for (const r of s.result ?? []) {
              for (const item of r?.items ?? []) {
                absorb(item?.keyword, item);
                const k = normalizeKeyword(item?.keyword);
                if (k) found.push({ k, vol: national.get(k)?.volume ?? null, by: 'labs' });
              }
            }
          } catch (err) {
            log(`[keyword-finder] searches containing "${phrase}" failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      // New keywords only, most searched first, capped: they all go to the relevance check.
      const known = new Set(candidates);
      const seen = new Set<string>();
      const fresh = found
        .filter((f) => !known.has(f.k) && !seen.has(f.k) && (seen.add(f.k), true))
        .sort((a, b) => (b.vol ?? -1) - (a.vol ?? -1))
        .slice(0, FINDER_DEFAULTS.widenMax);
      // Labs' national figures for Google's ideas, as in step 1c.
      const unmeasured = fresh.filter((f) => !national.has(f.k)).map((f) => f.k);
      if (unmeasured.length) {
        try {
          for (let at = 0; at < unmeasured.length; at += FINDER_DEFAULTS.overviewBatch) {
            const ov = await labs.keywordOverview({ keywords: unmeasured.slice(at, at + FINDER_DEFAULTS.overviewBatch), location_code: country, language_code: language });
            cost += ov.cost;
            breakdown.labs_overview += ov.cost;
            for (const r of ov.result ?? []) for (const item of r?.items ?? []) absorb(item?.keyword, item);
          }
        } catch (err) {
          log(`[keyword-finder] Labs figures for the widening failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      let added = 0;
      for (const f of fresh) {
        if (!national.has(f.k)) national.set(f.k, { volume: null, difficulty: null, intent: null });
        candidates.push(f.k);
        widenedSet.add(f.k);
        foundBy.set(f.k, f.by);
        if (passesFree(f.k)) {
          clean.push(f.k);
          added += 1;
        }
      }
      widened = { usable_before: clean.length - added, phrases, added, cost_usd: Number((cost - before).toFixed(6)) };
      log(
        `[keyword-finder] seed="${seed}" widened: ${widened.usable_before} usable, phrases=${JSON.stringify(phrases)} ` +
          `proposed=${JSON.stringify(proposed.map((k) => `${k}=${national.get(k)?.volume ?? 'none'}`))} added=${added} cost_usd=${widened.cost_usd}`,
      );
    }

    let keywords = clean;
    if (relevance && hasBusinessContext(params.business) && clean.length > 0) {
      relevanceRun = await relevance(clean, params.business!);
      if (relevanceRun.cost_usd === null) aiCost = null;
      else if (aiCost !== null) aiCost += relevanceRun.cost_usd;
      keywords = [];
      for (const k of clean) {
        const v = relevanceRun.verdicts.get(k);
        if (v && v.customer_search === true) {
          keywords.push(k);
          continue;
        }
        excluded.push(
          excludedRow(k, 'relevance', v ? { customer_search: v.customer_search, reason: v.reason, source: v.source } : { customer_search: null, reason: 'Could not be checked', source: 'unchecked' }),
        );
      }
    }

    const keptAfterRelevance = keywords.length;

    // ---- 2. Local volume, when a town or state was asked for. ----
    let levelUsed: GeoStep | null = null;
    let notice: string | null = null;
    let ladder: unknown[] = [];
    const localVolumes = new Map<string, number | null>();
    const stateVolumes = new Map<string, number | null>();
    let townLevel: GeoStep | null = null;
    let estimating = false;

    const summed = [...new Set(params.location_codes ?? [])].filter((c) => c !== country);
    const wantsLocal = summed.length < 2 && params.location_code !== undefined && params.location_code !== country;
    if (summed.length >= 2) {
      if (!geo) throw new Error('a location_code below country level needs the geo service');
      const local = await geo.summedVolumes({ keywords, country_iso: params.country_iso, location_codes: summed, language_code: language });
      cost += local.cost_usd;
      breakdown.ads_volume += local.cost_usd;
      levelUsed = local.level_used;
      notice = local.notice;
      ladder = local.ladder as unknown[];
      for (const item of local.items) localVolumes.set(item.keyword, item.search_volume);
    } else if (wantsLocal) {
      if (!geo) throw new Error('a location_code below country level needs the geo service');
      const local = await geo.localVolumes({
        keywords,
        country_iso: params.country_iso,
        location_code: params.location_code!,
        language_code: language,
      });
      cost += local.cost_usd;
      breakdown.ads_volume += local.cost_usd;
      levelUsed = local.level_used;
      notice = local.notice;
      ladder = local.ladder as unknown[];
      for (const item of local.items) localVolumes.set(item.keyword, item.search_volume);
      // Nathan's estimate needs the state figure next to the town one.
      if (params.area_estimate && keywords.length > 0) {
        const stateStep = (local.ladder as Array<{ step: GeoStep }>).map((a) => a.step).find((st) => st.location_type === 'State') ?? null;
        townLevel = local.level_used && local.level_used.depth === 0 ? local.level_used : null;
        if (stateStep && local.level_used?.location_code === stateStep.location_code) {
          for (const [k, v] of localVolumes) stateVolumes.set(k, v);
        } else if (stateStep) {
          try {
            const st = await geo.summedVolumes({
              keywords,
              country_iso: params.country_iso,
              location_codes: [stateStep.location_code],
              language_code: language,
              // Every figure is wanted here, however thin: it is an input to an estimate, not a list.
              rules: { ...GEO_SUFFICIENCY, minCovered: 0, minCoverageRatio: 0 },
            });
            cost += st.cost_usd;
            breakdown.ads_volume += st.cost_usd;
            for (const item of st.items) stateVolumes.set(item.keyword, item.search_volume);
          } catch (err) {
            // The estimate falls back to national figures; the search itself goes on.
            log(`[keyword-finder] state figures for the estimate failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        estimating = true;
      }
      if (local.skipped_keywords.length) {
        log(`[keyword-finder] ${local.skipped_keywords.length} keyword(s) could not be priced locally by Google Ads`);
      }
    }

    // A local level was asked for and produced usable figures: the list is judged locally.
    const scope: VolumeScope = levelUsed && !isCountry(levelUsed, country) ? 'local' : 'national';
    const levelName = levelUsed ? levelUsed.location_name.split(',')[0] : null;

    // ---- 2b. Step 3: merge variants. Free, and before the paid first-page check. ----
    const merged = mergeVariants(
      keywords,
      (k) => ({ national: national.get(k)?.volume ?? null, local: scope === 'local' ? (localVolumes.get(k) ?? null) : null }),
      seed,
    );
    keywords = merged.kept;
    for (const v of merged.variants.values()) cleaned.variants_merged += v.length;

    // ---- 3. Score, light, sort. ----
    const items: FinderItem[] = keywords.map((keyword) => {
      const nat = national.get(keyword) ?? { volume: null, difficulty: null, intent: null };
      const local = localVolumes.get(keyword) ?? null;
      // D5: a reported 0 at this level is unknown (long-tail), never a 0 in the score.
      const volumeUsed = knownVolume(scope === 'local' ? local : nat.volume);

      const usable = usableDifficulty(nat.difficulty);
      const scored = evaluateScoreAndLight(
        {
          search_volume: volumeUsed,
          keyword_difficulty: usable,
          intent: nat.intent,
          volume_scope: scope,
        },
        rules,
      );

      const partial = {
        keyword,
        is_seed: keyword === seed,
        national_volume: nat.volume,
        local_volume: local,
        volume_used: volumeUsed,
        volume_scope: scope,
        keyword_difficulty: usable,
        difficulty_reported: nat.difficulty,
        intent: nat.intent,
        opportunity_score: scored.score,
        light: scored.light,
        serp: null as SerpSignal | null,
        long_tail: volumeUsed === null,
        relevance: relevanceRun
          ? (() => { const v = relevanceRun!.verdicts.get(keyword)!; return { customer_search: v.customer_search, reason: v.reason, source: v.source, ...(v.stage ? { stage: v.stage } : {}) }; })()
          : null,
      };

      const row: FinderItem = { ...partial, light_label: TRAFFIC_LIGHT_LABELS[scored.light], reason: reasonFor(partial, levelName) };
      if (estimating && params.area_estimate) {
        const est = estimateDemand(
          { town: townLevel ? local : null, state: stateVolumes.get(keyword) ?? null, national: nat.volume },
          params.area_estimate,
        );
        row.estimated_demand = est.demand;
        row.demand_source = est.source;
      }
      const variants = merged.variants.get(keyword);
      if (variants) row.variants = variants;
      const fb = foundBy.get(keyword);
      if (fb) row.found_by = fb;
      if (widenedSet.has(keyword)) row.widened = true;
      if (nat.cpc !== undefined) row.cpc = nat.cpc;
      return row;
    });

    // Best opportunity first; anything we could not score goes last, never in the middle where it
    // would read as mediocre rather than unmeasured.
    // Change 3: keywords with real volume first (best opportunity first, unscored last), then the
    // long-tail ones (green, then yellow, then red; easier first).
    const lightRank: Record<string, number> = { green: 0, yellow: 1, unknown: 2, red: 3 };
    // Nathan's rule: in a small town Google shows 0/10/20 for nearly everything, so the order comes
    // from the same score computed on the estimated demand. The verdict (light) stays on the measured
    // figures: the estimate orders, it never upgrades a keyword.
    const orderScore = new Map<FinderItem, number | null>();
    if (estimating) {
      for (const row of items) {
        orderScore.set(
          row,
          row.estimated_demand
            ? evaluateScoreAndLight({ search_volume: row.estimated_demand, keyword_difficulty: row.keyword_difficulty, intent: row.intent, volume_scope: row.volume_scope }, rules).score
            : null,
        );
      }
    }
    // The funnel (relevance V6): ready-to-hire searches count fully, top-of-funnel ones less. Only
    // the order changes; the score shown stays the measured one.
    const w = (row: FinderItem) => stageWeight(row.relevance?.stage);
    const weighted = (row: FinderItem, x: number | null) => (x === null ? null : x * w(row));
    const byOrderScore = (a: FinderItem, b: FinderItem): number => {
      const as = weighted(a, orderScore.get(a) ?? null);
      const bs = weighted(b, orderScore.get(b) ?? null);
      if (as === bs) return 0;
      if (as === null) return 1;
      if (bs === null) return -1;
      return bs - as;
    };
    // Top of the funnel (the wider topic, other kinds of provider) comes after the searches for this
    // business's own service, however many people make it: "gyms near me" never leads a yoga list.
    const isTop = (row: FinderItem) => row.relevance?.stage === 'top';
    items.sort((a, b) => {
      if (a.long_tail !== b.long_tail) return a.long_tail ? 1 : -1;
      if (isTop(a) !== isTop(b)) return isTop(a) ? 1 : -1;
      if (estimating) {
        const d = byOrderScore(a, b);
        if (d !== 0) return d;
      }
      if (a.long_tail) {
        if (w(a) !== w(b)) return w(b) - w(a);
        if (lightRank[a.light] !== lightRank[b.light]) return lightRank[a.light] - lightRank[b.light];
        return (a.keyword_difficulty ?? 101) - (b.keyword_difficulty ?? 101);
      }
      if (a.opportunity_score === null && b.opportunity_score === null) return 0;
      if (a.opportunity_score === null) return 1;
      if (b.opportunity_score === null) return -1;
      return b.opportunity_score * w(b) - a.opportunity_score * w(a);
    });

    // ---- 3b. Change 4: "near me" keywords leave the post ideas for the Business Profile tip. ----
    // After the relevance check (an off-target near-me search is dropped, not tipped) and before the
    // SERP check, so a near-me keyword never takes one of the paid first-page checks (D11).
    const isNearMeKeyword = nearMeMatcher(params.near_me_terms ?? nearMeTerms ?? NEAR_ME_TERMS_DEFAULT);
    const nearMe: FinderItem[] = [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (isNearMeKeyword(items[i].keyword)) nearMe.unshift(...items.splice(i, 1));
    }

    // ---- 4. The optional SERP check, on the best rows only. ----
    let serpChecked = 0;
    if ((params.serp_check ?? 'off') === 'top') {
      if (!serp) throw new Error('the SERP check needs the serp service');
      const targets = items.slice(0, FINDER_DEFAULTS.serpTopN);

      // A small pool: enough to keep an interactive search quick, not enough to trip the
      // provider's per-minute ceiling.
      const queue = [...targets];
      const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
        for (;;) {
          const row = queue.shift();
          if (!row) return;
          try {
            const r = await serp.check({
              keyword: row.keyword,
              location_code: params.serp_location_code ?? params.location_code ?? country,
              language_code: language,
            });
            row.serp = r.signal;
            cost += r.cost_usd;
            breakdown.serp_check += r.cost_usd;
            serpChecked += 1;
          } catch (err) {
            // One failed SERP call must not lose a search the user has already paid for.
            log(`[keyword-finder] SERP check failed for "${row.keyword}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      });
      await Promise.all(workers);

      // Re-judge only the rows the check covered. The score does not read the SERP, so the
      // ordering stands; only the verdict and its sentence move.
      for (const row of targets) {
        if (!row.serp) continue;
        const rescored = evaluateScoreAndLight(
          {
            search_volume: row.volume_used,
            keyword_difficulty: row.keyword_difficulty,
            intent: row.intent,
            volume_scope: row.volume_scope,
            serp: { article_viable: row.serp.article_viable, ugc_results: row.serp.ugc_results },
          },
          rules,
        );
        row.light = rescored.light;
        row.light_label = TRAFFIC_LIGHT_LABELS[rescored.light];
        row.reason = reasonFor(row, levelName);
      }
    }

    const withoutData = items.filter((i) => i.opportunity_score === null).length;
    log(
      `[keyword-finder] seed="${seed}" mode=${mode} returned=${items.length} near_me=${nearMe.length} dropped=${excluded.length} no_data=${withoutData} ` +
        `scope=${scope} level=${levelUsed?.location_name ?? 'national'} serp_checked=${serpChecked} cost_usd=${cost.toFixed(4)}`,
    );

    return {
      seed,
      mode,
      items,
      level_used: scope === 'local' ? levelUsed : null,
      country_location_code: country,
      notice,
      geo_ladder: ladder,
      keywords_without_data: withoutData,
      serp_checked: serpChecked,
      relevance: {
        ran: !!relevanceRun?.ran,
        prompt_version: relevanceRun?.prompt_version ?? null,
        kept: keptAfterRelevance,
        dropped: excluded.filter((e) => e.dropped_by === 'relevance' && e.relevance.customer_search === false).length,
        unchecked: excluded.filter((e) => e.dropped_by === 'relevance' && e.relevance.customer_search === null).length,
        cached: relevanceRun?.cached ?? 0,
        cost_usd: relevanceRun ? aiCost : 0,
        ...(() => {
          const kept = relevanceRun ? [...relevanceRun.verdicts.values()].filter((v) => v.customer_search === true) : [];
          if (!kept.some((v) => v.stage)) return {};
          const stages: Record<RelevanceStage, number> = { bottom: 0, middle: 0, top: 0 };
          for (const v of kept) if (v.stage) stages[v.stage] += 1;
          return { stages };
        })(),
      },
      excluded,
      cleaned,
      near_me: nearMe,
      ...(params.widen_thin_seed ? { widened } : {}),
      cost_usd: Number(cost.toFixed(6)),
      cost_breakdown: {
        labs_related: Number(breakdown.labs_related.toFixed(6)),
        labs_overview: Number(breakdown.labs_overview.toFixed(6)),
        ads_volume: Number(breakdown.ads_volume.toFixed(6)),
        serp_check: Number(breakdown.serp_check.toFixed(6)),
        ads_ideas: Number(breakdown.ads_ideas!.toFixed(6)),
      },
      rules,
    };
  }

  return { discover };
}

/**
 * The shorter parts of a seed of three or more words, for "searches containing": the seed less its
 * last word and less its first ("college admissions consulting" → "college admissions",
 * "admissions consulting"). Two words at least; a two-word seed has none.
 */
export function seedParts(seed: string): string[] {
  const w = normalizeKeyword(seed).split(' ').filter(Boolean);
  if (w.length < 3) return [];
  return [...new Set([w.slice(0, -1).join(' '), w.slice(1).join(' ')])];
}

/** The business's listed services as search phrases: "college list building, application essay help" → two. */
export function servicePhrases(services: string | undefined | null): string[] {
  const out: string[] = [];
  for (const part of (services ?? '').split(/[,;\n|]+/)) {
    const k = normalizeKeyword(part);
    if (k && k.length >= 3 && !out.includes(k)) out.push(k);
  }
  return out;
}

function isCountry(step: GeoStep, countryCode: number): boolean {
  return step.location_code === countryCode;
}
