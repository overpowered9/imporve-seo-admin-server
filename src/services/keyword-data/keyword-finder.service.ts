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
import type { DataForSeoCallResult, DataForSeoClient, DfsKeywordOverviewResult } from './dataforseo.client.js';
import { normalizeKeyword, normalizeLanguageCode, type KeywordIntent } from './keyword-data.types.js';
import { normalizeDifficulty, normalizeIntent, normalizeVolume } from './normalize.js';
import {
  SCORING_DEFAULTS,
  TRAFFIC_LIGHT_LABELS,
  evaluateScoreAndLight,
  type ScoringRules,
  type TrafficLight,
  type VolumeScope,
} from './keyword-scoring.js';
import type { GeoService, GeoStep } from './keyword-geo.service.js';
import type { SerpSignal } from './serp-signal.service.js';
import { hasBusinessContext, type BusinessContext, type RelevanceRun } from './keyword-relevance.js';
import { nearMeMatcher, NEAR_ME_TERMS_DEFAULT } from './keyword-near-me.js';
import { knownVolume } from './keyword-scoring.js';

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
  /** Labs related_keywords depth: 1 returns up to 8, 2 up to 72, 3 up to 584. */
  depthForLimit: (limit: number) => (limit <= 60 ? 2 : 3),
  /**
   * How many of the top rows the SERP check covers. Ten keeps an opt-in check at roughly four
   * cents a search (measured: $0.0035 per SERP call) rather than scaling with the list length.
   */
  serpTopN: 10,
  /**
   * Hard ceiling for both modes. 100 is a product decision, not a provider one: Labs would serve
   * far more, but a list nobody will read through is not worth paying for, and the Google Ads
   * ladder prices per request either way. The caller chooses anything from 1 to this.
   */
  maxLimit: 100,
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
  relevance: { customer_search: boolean | null; reason: string; source: string } | null;
}

/** Change 1: a keyword the relevance check dropped (or could not judge): admin only, never shown to users. */
export interface ExcludedItem {
  keyword: string;
  national_volume: number | null;
  keyword_difficulty: number | null;
  difficulty_reported: number | null;
  intent: KeywordIntent | null;
  relevance: { customer_search: boolean | null; reason: string; source: string };
}

export interface FinderCostBreakdown {
  labs_related: number;
  labs_overview: number;
  ads_volume: number;
  serp_check: number;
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
  relevance: { ran: boolean; prompt_version: string | null; kept: number; dropped: number; unchecked: number; cached: number; cost_usd: number | null };
  /** Change 1: dropped and unchecked keywords, for the admin view only. */
  excluded: ExcludedItem[];
  /**
   * Change 4: relevant keywords that are "near me" searches (keyword-near-me.ts). Not post ideas:
   * users see them in one Google Business Profile tip; the admin sees them with their figures.
   * Never given the paid first-page check (D11).
   */
  near_me: FinderItem[];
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
}

export interface DiscoverParams {
  seed: string;
  /** ISO 3166-1 alpha-2 of the country, e.g. "us". */
  country_iso: string;
  /** The country's own Google location code, e.g. 2840. */
  country_location_code: number;
  /** A town or state code to localise volume to. Omit, or pass the country code, for national. */
  location_code?: number;
  language_code?: string;
  mode?: FinderMode;
  limit?: number;
  /** Default 'off'. The SERP check costs money, so it is never on by accident. */
  serp_check?: SerpCheckMode;
  rules?: ScoringRules;
  /** Change 1: niche and business type (plus services and description, D2) for the relevance check. */
  business?: BusinessContext;
  /** Change 4: the near-me word list. Default NEAR_ME_TERMS_DEFAULT; an empty list turns the split off. */
  near_me_terms?: readonly string[];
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
  const { labs, geo, serp, relevance, nearMeTerms, log = (l: string) => console.log(l) } = deps;

  async function discover(params: DiscoverParams): Promise<FinderResult> {
    const mode: FinderMode = params.mode ?? 'list';
    const rules = params.rules ?? SCORING_DEFAULTS;
    const language = normalizeLanguageCode(params.language_code) || 'en';
    const seed = normalizeKeyword(params.seed);
    if (!seed) throw new Error('seed is required');

    const limit = Math.min(
      FINDER_DEFAULTS.maxLimit,
      Math.max(1, params.limit ?? FINDER_DEFAULTS.limit[mode]),
    );
    const country = params.country_location_code;

    // ---- 1. Discovery and the seed itself, nationally. Labs cannot do better than a country. ----
    let cost = 0;
    const breakdown: FinderCostBreakdown = { labs_related: 0, labs_overview: 0, ads_volume: 0, serp_check: 0 };
    let aiCost: number | null = 0;
    // Two independent calls, and they are not equally important. related_keywords IS the product:
    // without it there is no list and nothing to show. keyword_overview only fills in the seed's
    // own row. So a failure of the second must not throw away the first — along with the money
    // already spent on it. Settled rather than all.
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

    const national = new Map<string, { volume: number | null; difficulty: number | null; intent: KeywordIntent | null }>();
    const order: string[] = [];

    const absorb = (keyword: unknown, kwData: { keyword_info?: unknown; keyword_properties?: unknown; search_intent_info?: unknown } | null) => {
      const k = normalizeKeyword(keyword);
      if (!k) return;
      const info = (kwData?.keyword_info ?? null) as { search_volume?: unknown } | null;
      const props = (kwData?.keyword_properties ?? null) as { keyword_difficulty?: unknown } | null;
      const intentInfo = (kwData?.search_intent_info ?? null) as { main_intent?: unknown } | null;
      if (!national.has(k)) order.push(k);
      national.set(k, {
        volume: normalizeVolume(info?.search_volume),
        difficulty: normalizeDifficulty(props?.keyword_difficulty),
        intent: normalizeIntent(intentInfo?.main_intent),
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

    const candidates = order.slice(0, limit);

    // ---- 1b. Change 1: the relevance check, BEFORE any paid per-keyword lookup (D11). ----
    // Dropped and unchecked keywords leave the list (admin sees them in `excluded`) and are never
    // priced by Google Ads or checked on the first page.
    let relevanceRun: RelevanceRun | null = null;
    const excluded: ExcludedItem[] = [];
    let keywords = candidates;
    if (relevance && hasBusinessContext(params.business)) {
      relevanceRun = await relevance(candidates, params.business!);
      if (relevanceRun.cost_usd === null) aiCost = null;
      else if (aiCost !== null) aiCost += relevanceRun.cost_usd;
      keywords = [];
      for (const k of candidates) {
        const v = relevanceRun.verdicts.get(k);
        if (v && v.customer_search === true) {
          keywords.push(k);
          continue;
        }
        const nat = national.get(k) ?? { volume: null, difficulty: null, intent: null };
        excluded.push({
          keyword: k,
          national_volume: nat.volume,
          keyword_difficulty: usableDifficulty(nat.difficulty),
          difficulty_reported: nat.difficulty,
          intent: nat.intent,
          relevance: v ? { customer_search: v.customer_search, reason: v.reason, source: v.source } : { customer_search: null, reason: 'Could not be checked', source: 'unchecked' },
        });
      }
    }

    // ---- 2. Local volume, when a town or state was asked for. ----
    let levelUsed: GeoStep | null = null;
    let notice: string | null = null;
    let ladder: unknown[] = [];
    const localVolumes = new Map<string, number | null>();

    const wantsLocal = params.location_code !== undefined && params.location_code !== country;
    if (wantsLocal) {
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
      if (local.skipped_keywords.length) {
        log(`[keyword-finder] ${local.skipped_keywords.length} keyword(s) could not be priced locally by Google Ads`);
      }
    }

    // A local level was asked for and produced usable figures: the list is judged locally.
    const scope: VolumeScope = levelUsed && !isCountry(levelUsed, country) ? 'local' : 'national';
    const levelName = levelUsed ? levelUsed.location_name.split(',')[0] : null;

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
        relevance: relevanceRun ? (() => { const v = relevanceRun!.verdicts.get(keyword)!; return { customer_search: v.customer_search, reason: v.reason, source: v.source }; })() : null,
      };

      return { ...partial, light_label: TRAFFIC_LIGHT_LABELS[scored.light], reason: reasonFor(partial, levelName) };
    });

    // Best opportunity first; anything we could not score goes last, never in the middle where it
    // would read as mediocre rather than unmeasured.
    // Change 3: keywords with real volume first (best opportunity first, unscored last), then the
    // long-tail ones (green, then yellow, then red; easier first).
    const lightRank: Record<string, number> = { green: 0, yellow: 1, unknown: 2, red: 3 };
    items.sort((a, b) => {
      if (a.long_tail !== b.long_tail) return a.long_tail ? 1 : -1;
      if (a.long_tail) {
        if (lightRank[a.light] !== lightRank[b.light]) return lightRank[a.light] - lightRank[b.light];
        return (a.keyword_difficulty ?? 101) - (b.keyword_difficulty ?? 101);
      }
      if (a.opportunity_score === null && b.opportunity_score === null) return 0;
      if (a.opportunity_score === null) return 1;
      if (b.opportunity_score === null) return -1;
      return b.opportunity_score - a.opportunity_score;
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
              location_code: params.location_code ?? country,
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
        kept: relevanceRun?.ran ? keywords.length : candidates.length,
        dropped: excluded.filter((e) => e.relevance.customer_search === false).length,
        unchecked: excluded.filter((e) => e.relevance.customer_search === null).length,
        cached: relevanceRun?.cached ?? 0,
        cost_usd: relevanceRun ? aiCost : 0,
      },
      excluded,
      near_me: nearMe,
      cost_usd: Number(cost.toFixed(6)),
      cost_breakdown: {
        labs_related: Number(breakdown.labs_related.toFixed(6)),
        labs_overview: Number(breakdown.labs_overview.toFixed(6)),
        ads_volume: Number(breakdown.ads_volume.toFixed(6)),
        serp_check: Number(breakdown.serp_check.toFixed(6)),
      },
      rules,
    };
  }

  return { discover };
}

function isCountry(step: GeoStep, countryCode: number): boolean {
  return step.location_code === countryCode;
}
