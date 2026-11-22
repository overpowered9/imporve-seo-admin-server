/**
 * Opportunity score and traffic light. Pure functions, no I/O, so thresholds can be re-tuned
 * against a fetched list without paying for the fetch again.
 *
 * WHERE THIS DEPARTS FROM THE ORIGINAL SPEC, AND WHY
 *
 * 1. The spec's intent weights were transactional 1.4, informational 1.0, commercial 0.6. The
 *    commercial weight is backwards for a content tool. "best leather wallets for men" is a
 *    commercial-investigation query: the searcher has their wallet out and is choosing between
 *    options, which is the single most valuable thing a small business can rank an article for.
 *    Informational is how you build the topical authority that makes the commercial pages rank at
 *    all, so it is not far behind. Navigational is someone looking for a named brand; unless that
 *    brand is yours, it is close to worthless, and the spec gave it the same 0.8 as "unknown".
 *
 * 2. The spec's fourth gate ("a page-1 result with domain_rank < 30") is doubly impossible. It
 *    needs a live SERP call per keyword, which on a 100-keyword list is 100 paid calls to compute
 *    a filter; and `/serp/google/organic/live/advanced` returns no `domain_rank` field at all
 *    (verified live, 17 Nov 2026). What the page DOES show is whether Google is serving shopping
 *    units, and whether Reddit/Facebook/Quora hold the top ten. Those replace it, as an opt-in
 *    paid check — see SerpVerdict and serp-signal.service.ts.
 *
 * 3. The spec has no honest answer for a keyword DataForSEO knows nothing about, and would colour
 *    it red ("tough fight"). That is a lie: we do not know that it is hard, we know nothing at all.
 *    Hence the `unknown` tier. On the real pull that started this work, 14 of 30 keywords were in
 *    exactly that state.
 *
 * 4. Difficulty is Labs-only. Google Ads `competition` and `cpc` are ad-auction signals and are
 *    never read here — a keyword can be fiercely bid on and trivial to rank for, and the reverse.
 */
import type { KeywordIntent } from './keyword-data.types.js';

export type TrafficLight = 'green' | 'yellow' | 'red' | 'unknown';

/**
 * What the optional SERP check concluded. Only the two fields that change a verdict; the full
 * picture lives on SerpSignal.
 */
export interface SerpVerdict {
  /** False when Google is showing shopping units: a decision about the query, not a difficulty. */
  article_viable: boolean;
  /** Reddit / Facebook / Quora / YouTube results inside the top ten. */
  ugc_results: number;
}

/** Whether the volume being scored is a local figure or a national one. Changes the volume bar. */
export type VolumeScope = 'local' | 'national';

export const SCORING_DEFAULTS = Object.freeze({
  intentWeights: Object.freeze({
    transactional: 1.3,
    commercial: 1.2,
    informational: 1.0,
    navigational: 0.4,
  } satisfies Record<KeywordIntent, number>),
  /** Applied when DataForSEO gave us no intent at all. Below informational, above navigational. */
  unknownIntentWeight: 0.9,
  /** Difficulty at or below this is an easy win, all else being equal. */
  easyDifficulty: 30,
  /** Above this, a keyword is a hard fight regardless of volume. */
  hardDifficulty: 50,
  /**
   * The volume floor worth writing for. A town of 15,000 people will never produce 150 searches a
   * month for a service term, so holding local figures to a national bar would paint every genuine
   * local opportunity red.
   */
  minVolume: Object.freeze({ local: 20, national: 100 } satisfies Record<VolumeScope, number>),
  /** Divisor that maps the raw product onto roughly 0-100. See rawToScore. */
  scoreDivisor: 6.5,
  /**
   * User-generated results in the top ten before we call a SERP beatable. One Reddit thread is
   * noise; two or more means Google could not find enough good pages, which is the opening.
   */
  minUgcForWeakSerp: 2,
});

export type ScoringRules = typeof SCORING_DEFAULTS;

/**
 * D5 (Nathan's change 3, decided 23 Nov 2026): the volume the score and the light may use. A reported
 * 0 (city-level Google Ads reports 0 below its threshold: 31 of 100 dentist rows in Palo Alto) and a
 * missing figure are both "unknown". Such a keyword is long-tail: never scored as 0, never red
 * because of volume.
 */
export function knownVolume(volume: number | null | undefined): number | null {
  return typeof volume === 'number' && Number.isFinite(volume) && volume > 0 ? volume : null;
}

export function intentWeight(intent: KeywordIntent | null, rules: ScoringRules = SCORING_DEFAULTS): number {
  if (!intent) return rules.unknownIntentWeight;
  return rules.intentWeights[intent] ?? rules.unknownIntentWeight;
}

/**
 * Opportunity score, 0-100.
 *
 * `(100 - difficulty)` is how much room there is to rank; `log10(1 + volume)` is how much traffic
 * is on offer, compressed so a 100,000-search head term does not drown out every realistic target
 * (10 -> 1.0, 1k -> 3.0, 100k -> 5.0); intent is how much a visitor is worth when they arrive.
 *
 * Returns null when difficulty or volume is unknown. A score computed from a guess would be worse
 * than no score, because the whole list is sorted by it.
 */
export function opportunityScore(
  input: { search_volume: number | null; keyword_difficulty: number | null; intent: KeywordIntent | null },
  rules: ScoringRules = SCORING_DEFAULTS,
): number | null {
  const { keyword_difficulty: difficulty } = input;
  // D5 (23 Nov 2026): a volume of 0 at the level measured means "below what Google reports", not
  // "nobody searches": it is unknown, never a 0 in the score.
  const volume = knownVolume(input.search_volume);
  if (volume === null || difficulty === null) return null;
  if (!Number.isFinite(volume) || !Number.isFinite(difficulty)) return null;

  const room = 100 - Math.min(100, Math.max(0, difficulty));
  const traffic = Math.log10(1 + Math.max(0, volume));
  const raw = room * traffic * intentWeight(input.intent, rules);
  return Math.max(0, Math.min(100, Math.round(raw / rules.scoreDivisor)));
}

export interface GateResult {
  /** Reachable: difficulty is low enough to be worth trying. */
  difficulty_ok: boolean | null;
  /** Worth it: enough people search it at the level we measured. */
  volume_ok: boolean | null;
  /** Useful: not someone hunting for a brand that is not yours. */
  intent_ok: boolean | null;
  /** Beatable: user-generated results hold part of page one. Null unless the SERP check ran. */
  serp_weakness: boolean | null;
  /** False when Google serves shopping units for this query. Null unless the SERP check ran. */
  serp_article_viable: boolean | null;
}

export function evaluateGates(
  input: {
    search_volume: number | null;
    keyword_difficulty: number | null;
    intent: KeywordIntent | null;
    volume_scope: VolumeScope;
    serp?: SerpVerdict | null;
  },
  rules: ScoringRules = SCORING_DEFAULTS,
): GateResult {
  const serp = input.serp ?? null;
  return {
    difficulty_ok: input.keyword_difficulty === null ? null : input.keyword_difficulty <= rules.easyDifficulty,
    volume_ok: knownVolume(input.search_volume) === null ? null : (knownVolume(input.search_volume) as number) >= rules.minVolume[input.volume_scope],
    intent_ok: input.intent === null ? null : input.intent !== 'navigational',
    serp_weakness: serp === null ? null : serp.ugc_results >= rules.minUgcForWeakSerp,
    serp_article_viable: serp === null ? null : serp.article_viable,
  };
}

/**
 * The traffic light a non-technical owner actually reads.
 *
 *   green   — go: reachable difficulty, real demand, useful intent.
 *   yellow  — worth it: one of those is soft, but it is still a sensible target.
 *   red     — tough fight: difficulty is genuinely high, or there is no demand to win.
 *   unknown — we have no data. Not a judgement, an absence of one.
 *
 * The paid SERP check moves a verdict in one of two ways, and only on positive evidence:
 *
 *   PROMOTES when user-generated threads hold part of the top ten. Google could not find enough
 *   good pages, so a competent article has room. A yellow becomes green.
 *
 *   DEMOTES to red when Google is serving shopping units. That is not a measure of competition,
 *   it is Google deciding the query is a purchase — and no article outranks a product carousel.
 *   This is the one demotion allowed, because it rests on something the check SAW, not on an
 *   absence of evidence. "No UGC found" never demotes: on a ten-result sample that is weak.
 */
export function trafficLight(
  input: {
    search_volume: number | null;
    keyword_difficulty: number | null;
    intent: KeywordIntent | null;
    volume_scope: VolumeScope;
    serp?: SerpVerdict | null;
  },
  rules: ScoringRules = SCORING_DEFAULTS,
): TrafficLight {
  const { keyword_difficulty: difficulty } = input;
  const volume = knownVolume(input.search_volume);

  // Seen, not inferred: Google is selling here, so an article is the wrong tool whatever the
  // difficulty score says. Checked before the unknown branch, because this is exactly the case
  // where difficulty is reported as 0 and we would otherwise have nothing to say.
  if (input.serp && !input.serp.article_viable) return 'red';

  const gates = evaluateGates(input, rules);

  // A definite no: too hard to reach, or a brand search for someone else.
  if (difficulty !== null && difficulty > rules.hardDifficulty) return 'red';
  if (gates.intent_ok === false) return 'red';

  // D5: no volume figure at this level (missing or a reported 0) = long-tail. Never red for volume:
  // Easy win when forum and social threads hold the first page, otherwise Possible (yellow).
  // (Before 23 Nov: a reported 0 was red, "nobody appears to search this", and no data was "unknown".)
  if (volume === null) return gates.serp_weakness === true ? 'green' : 'yellow';

  const difficultyEasy = gates.difficulty_ok === true;
  const volumeEnough = gates.volume_ok === true;

  // intent_ok === false already returned red above, so it cannot block a green here.
    if (difficultyEasy && volumeEnough) return 'green';
  if (gates.serp_weakness === true && volumeEnough) return 'green';

  // One side unknown and the other good is a yellow, not a green: we are guessing on half of it.
  if (difficultyEasy || volumeEnough) return 'yellow';
  if (difficulty === null || volume === null) return 'unknown';

  return 'yellow';
}


/**
 * Score and light together, so a caller cannot accidentally compute one from a different set of
 * inputs than the other — the two must always describe the same row.
 */
export function evaluateScoreAndLight(
  input: {
    search_volume: number | null;
    keyword_difficulty: number | null;
    intent: KeywordIntent | null;
    volume_scope: VolumeScope;
    serp?: SerpVerdict | null;
  },
  rules: ScoringRules = SCORING_DEFAULTS,
): { score: number | null; light: TrafficLight } {
  return { score: opportunityScore(input, rules), light: trafficLight(input, rules) };
}

/** The label shown beside the light. Kept here so the server and the panel cannot drift apart. */
export const TRAFFIC_LIGHT_LABELS: Readonly<Record<TrafficLight, string>> = Object.freeze({
  green: 'Easy win',
  yellow: 'Worth it',
  red: 'Tough fight',
  unknown: 'No data',
});
