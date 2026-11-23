/**
 * The Keyword Finder USER view (changes 2, 3, 4 and 5; Nathan, 23 Nov 2026).
 *
 * The admin keeps the full table (volumes, difficulty, intent, score, relevance, cost). A plugin
 * user gets only what this module builds from it, and the plugin route sends nothing else:
 *
 *   keyword · verdict ("Easy win" / "Possible" / "Skip") · one-line reason · long-tail flag ·
 *   can_write (the "Write this post" button), plus one Google Business Profile tip for the
 *   "near me" keywords.
 *
 * No search volume, difficulty, intent, score, cost or provider notice leaves the server here
 * (changes 3 and 5). The reasons are fixed sentences with no numbers in them (D6).
 *
 * Decisions (Waleed, 23 Nov):
 *   D4  green → Easy win, yellow → Possible, red → Skip. "No data" (difficulty unknown and too few
 *       searches to call it) → Possible, with the "isn't known yet" reason.
 *   D6  the reason templates below, as proposed in TASK2_ANALYSIS.md §9; one sentence added for a
 *       brand (navigational) search, which D6 did not cover (flagged for approval).
 *   D7  Skip rows are shown last, without the button.
 *   Change 3: long-tail rows come after the rows with real volume (the service's order).
 */
import type { TrafficLight } from './keyword-scoring.js';
import { evaluateGates, SCORING_DEFAULTS, type ScoringRules } from './keyword-scoring.js';
import { friendlyLocationName } from './keyword-geo.service.js';
import type { FinderItem, FinderResult } from './keyword-finder.service.js';
import { isNearMe, NEAR_ME_TERMS_DEFAULT } from './keyword-near-me.js';

export type UserVerdict = 'Easy win' | 'Possible' | 'Skip';

/** Change 3, word for word. The plugin shows it under a long-tail keyword. */
export const LONG_TAIL_LABEL = 'Long-tail: fewer searches, ready to buy';

/** D6 reason sentences (no numbers, no cost). Keys are stable; tests pin the text. */
export const USER_REASONS = Object.freeze({
  easy_low_competition: 'Few strong pages compete for this, and people here search it.',
  easy_forum: 'Forum and social posts fill the first page, so a solid post has room.',
  possible_established: 'People search this, but established pages rank for it. A thorough post can compete.',
  possible_few_searches: 'Easy to rank for, but few people search it.',
  possible_unknown_difficulty: "People search this; how hard it is to rank for isn't known yet.",
  long_tail: 'A specific search with little competition: a good fit for a focused post.',
  skip_strong_sites: 'Strong sites hold the first page, so a new post is unlikely to rank.',
  skip_products: 'Google shows product listings here, so a post is unlikely to rank.',
  /** Not in D6 (D6 had no brand-search case). Flagged for Waleed / Nathan to approve or replace. */
  skip_brand: 'People searching this want one particular website, so a post is unlikely to rank.',
});

export interface UserItem {
  keyword: string;
  verdict: UserVerdict;
  reason: string;
  long_tail: boolean;
  /** D7: false for Skip, so the "Write this post" button is not offered. */
  can_write: boolean;
}

export interface UserTip {
  /** The seed as a near-me search ("dentist near me"), for the tip sentence. */
  example: string;
  /** The near-me keywords that passed the relevance check, in the service's order. */
  keywords: string[];
}

export interface UserView {
  seed: string;
  /** "Palo Alto, California" when the list was judged locally, null when nationally. No volume. */
  place: string | null;
  items: UserItem[];
  tip: UserTip | null;
}

export function userVerdict(light: TrafficLight): UserVerdict {
  if (light === 'green') return 'Easy win';
  if (light === 'red') return 'Skip';
  return 'Possible';
}

type ReasonInput = Pick<FinderItem, 'light' | 'keyword_difficulty' | 'volume_used' | 'intent' | 'serp' | 'long_tail' | 'volume_scope'>;

/** D6: the one-line reason, picked from the same inputs the verdict came from. */
export function userReason(item: ReasonInput, rules: ScoringRules = SCORING_DEFAULTS): string {
  const verdict = userVerdict(item.light);
  const gates = evaluateGates(
    {
      search_volume: item.volume_used,
      keyword_difficulty: item.keyword_difficulty,
      intent: item.intent,
      volume_scope: item.volume_scope,
      serp: item.serp ? { article_viable: item.serp.article_viable, ugc_results: item.serp.ugc_results } : null,
    },
    rules,
  );

  if (verdict === 'Skip') {
    if (gates.serp_article_viable === false) return USER_REASONS.skip_products;
    if (item.keyword_difficulty !== null && item.keyword_difficulty > rules.hardDifficulty) return USER_REASONS.skip_strong_sites;
    if (gates.intent_ok === false) return USER_REASONS.skip_brand;
    return USER_REASONS.skip_strong_sites;
  }

  if (verdict === 'Easy win') {
    return gates.serp_weakness === true ? USER_REASONS.easy_forum : USER_REASONS.easy_low_competition;
  }

  // Possible.
  if (item.long_tail) {
    return item.keyword_difficulty === null || item.keyword_difficulty <= rules.easyDifficulty
      ? USER_REASONS.long_tail
      : USER_REASONS.possible_established;
  }
  if (item.keyword_difficulty === null) return USER_REASONS.possible_unknown_difficulty;
  if (gates.difficulty_ok === true && gates.volume_ok !== true) return USER_REASONS.possible_few_searches;
  return USER_REASONS.possible_established;
}

/** "dentist" → "dentist near me"; a seed that is already a near-me search is used as it is. */
export function nearMeExample(seed: string, terms: readonly string[] = NEAR_ME_TERMS_DEFAULT): string {
  const s = String(seed ?? '').replace(/\s+/g, ' ').trim();
  return isNearMe(s, terms) ? s : `${s} near me`;
}

/**
 * Build the user view from a Finder result. Order: post ideas in the service's order (real volume
 * first, long-tail after), then every Skip row last (D7).
 */
export function toUserView(result: Pick<FinderResult, 'seed' | 'items' | 'near_me' | 'level_used' | 'rules'>, terms: readonly string[] = NEAR_ME_TERMS_DEFAULT): UserView {
  const rules = result.rules && typeof result.rules.hardDifficulty === 'number' ? result.rules : SCORING_DEFAULTS;
  const all: UserItem[] = (result.items ?? []).map((item) => {
    const verdict = userVerdict(item.light);
    return {
      keyword: item.keyword,
      verdict,
      reason: userReason(item, rules),
      long_tail: !!item.long_tail,
      can_write: verdict !== 'Skip',
    };
  });
  const nearMe = (result.near_me ?? []).map((i) => i.keyword);
  return {
    seed: result.seed,
    place: result.level_used ? friendlyLocationName(result.level_used) : null,
    items: [...all.filter((i) => i.verdict !== 'Skip'), ...all.filter((i) => i.verdict === 'Skip')],
    tip: nearMe.length ? { example: nearMeExample(result.seed, terms), keywords: nearMe } : null,
  };
}
