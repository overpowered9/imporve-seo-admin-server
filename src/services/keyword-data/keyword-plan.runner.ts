/**
 * The keyword plan's background run (docs/KEYWORD_ALGORITHM.md step 7): the request that starts a
 * plan answers at once with its id; the plan fills in while the user watches.
 *
 *   finding   the Finder's search (Labs, Google's ideas, cleaning, relevance, local figures)
 *   checking  page-one checks for the hire keywords → the service pages are saved and shown
 *   articles  the other checks and the grouping → every page saved
 *   done      ready
 *
 * A run that fails, or finds no page worth writing, gives the credits back. A run a restart
 * killed is found by the housekeeping sweep and treated the same way.
 *
 * What a plugin user sees (planView): page type, main and supporting keywords, the Local demand
 * label, outline, local details, map firms, status. No search volume, score, chance or cost
 * (change 5: no numbers to users).
 */
import type { FinderResult } from './keyword-finder.service.js';
import { buildPlan, type BuildPlanDeps, type PlanArea, type PlanPage } from './keyword-plan.js';
import type { PlanItemRow, PlanRow, PlanStore } from '../../models/keyword-plans.js';
import { placesInKeyword } from './keyword-clean.js';
import { normalizePlace } from '../search-data/towns.js';
import type { PlanArticle } from './keyword-plan-articles.js';

export const PLAN_STALE_AFTER_MS = 20 * 60_000;
export const NO_PAGES_MESSAGE = 'No pages worth writing were found for this search. Your credits were returned.';

/**
 * Why a plan came out empty, for the user. When the relevance check turned down most of what was
 * found, the search almost always names a service the Business details do not describe (a yoga
 * studio's site asking for "pet grooming"), so say that and where to change it.
 */
const MISMATCH_LEAD = 'None of the searches for ';

/** BUSINESS_MISMATCH: the plan is empty because the Business details do not describe the service. */
export function planErrorCode(error: string | null | undefined): 'BUSINESS_MISMATCH' | null {
  return error && error.startsWith(MISMATCH_LEAD) ? 'BUSINESS_MISMATCH' : null;
}

export function noPagesMessage(seed: string, business: { niche?: string | null; business_type?: string | null } | null | undefined, excluded: ReadonlyArray<{ dropped_by?: string }>): string {
  const turnedDown = excluded.filter((e) => e.dropped_by === 'relevance').length;
  if (turnedDown < 20 || turnedDown < excluded.length / 2) return NO_PAGES_MESSAGE;
  const what = [business?.niche, business?.business_type].map((v) => String(v ?? '').trim()).filter((v) => v && !/^local[_ ]service$/i.test(v)).join(', ');
  return `${MISMATCH_LEAD}"${seed}" fit the business in your Business details${what ? ` (${what})` : ''}. If you offer this service, add it to your Business details (niche, services and description), then make the plan again. Your credits were returned.`;
}
export const FAILED_MESSAGE = 'The plan could not be finished. Your credits were returned. Please try again.';

export interface PlanCharge {
  user_id: number;
  website_id: number;
  amount: number;
  refund: (reason: string) => Promise<void>;
}

export interface RunPlanDeps {
  store: PlanStore;
  discover: () => Promise<FinderResult>;
  area: PlanArea;
  check: BuildPlanDeps['check'];
  checkSpent?: () => number;
  place?: BuildPlanDeps['place'];
  /** What the business does (the plan form): pages for services it never mentions are pushed down. */
  business?: BuildPlanDeps['business'];
  /** The Finder result, for the search log (030). */
  onResult?: (r: FinderResult) => void;
  ignoreWords?: ReadonlySet<string>;
  charge?: PlanCharge | null;
  log?: (l: string) => void;
  env?: NodeJS.ProcessEnv;
}

async function giveBack(store: PlanStore, planId: number, charge: PlanCharge | null | undefined, why: string, log: (l: string) => void) {
  if (!charge || charge.amount <= 0) return;
  try {
    await charge.refund(why);
    await store.markRefunded(planId);
  } catch (err) {
    log(`[keyword-plan] refund failed for plan ${planId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Runs one plan to the end. Never throws: the plan row says what happened. */
export async function runPlan(planId: number, deps: RunPlanDeps): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const { store } = deps;
  try {
    await store.setStage(planId, 'finding');
    const result = await deps.discover();
    deps.onResult?.(result);
    // The full list, ranked, kept with the plan (migration 032). Never fails the plan.
    try {
      await store.saveSearch(planId, result);
    } catch (err) {
      log(`[keyword-plan] plan ${planId}: keyword list not saved: ${err instanceof Error ? err.message : String(err)}`);
    }
    await store.setStage(planId, 'checking');
    const plan = await buildPlan(result, deps.area, {
      check: deps.check,
      place: deps.place,
      business: deps.business ?? null,
      log,
      env: deps.env,
      onProgress: async (pages: PlanPage[], stage) => {
        await store.saveItems(planId, pages);
        if (stage === 'hire') await store.setStage(planId, 'articles');
      },
    }, deps.ignoreWords);

    const dataforseo = Number((result.cost_usd + (deps.checkSpent?.() ?? 0)).toFixed(6));
    const ai = result.relevance.cost_usd === null || plan.ai_cost_usd === null ? null : Number((result.relevance.cost_usd + plan.ai_cost_usd).toFixed(6));
    const stats = {
      pages: plan.pages.length, checks: plan.checks, check_failures: plan.check_failures, grouping: plan.grouping, keywords: result.items.length + result.near_me.length, competitor_drops: plan.competitor_drops,
      // Town pages held back for want of local proof (change 6); the plan view says how to get them.
      ...(plan.town_pages_held.length ? { town_pages_held: plan.town_pages_held.slice(0, 30) } : {}),
      // The widening of a seed nobody searches (keyword-finder.service.ts); the plan view explains it.
      ...(result.widened ? { widened: { phrases: result.widened.phrases, added: result.widened.added, usable_before: result.widened.usable_before } } : {}),
    };

    if (plan.pages.length === 0) {
      await store.finish(planId, { status: 'failed', error: noPagesMessage(result.seed, deps.business, result.excluded), dataforseo_cost_usd: dataforseo, ai_cost_usd: ai, stats });
      await giveBack(store, planId, deps.charge, `Keyword plan ${planId}: no pages found`, log);
      return;
    }
    await store.finish(planId, { status: 'ready', dataforseo_cost_usd: dataforseo, ai_cost_usd: ai, stats });
    log(`[keyword-plan] plan ${planId} ready: ${plan.pages.length} pages, ${plan.checks} checks, dataforseo=$${dataforseo} ai=$${ai ?? 'n/a'}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`[keyword-plan] plan ${planId} failed: ${msg}`);
    try {
      await store.finish(planId, { status: 'failed', error: FAILED_MESSAGE });
    } catch (e) {
      log(`[keyword-plan] could not mark plan ${planId} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    await giveBack(store, planId, deps.charge, `Keyword plan ${planId} failed`, log);
  }
}

/**
 * Plans still "running" long after any run could last (a restart killed them): failed, credits
 * back. `refund` is asked per plan, with the amount the plan was charged.
 */
export async function sweepStalePlans(
  store: PlanStore,
  refund: (plan: PlanRow) => Promise<void>,
  log: (l: string) => void = (l) => console.log(l),
  olderThanMs = PLAN_STALE_AFTER_MS,
): Promise<number> {
  const stale = await store.stale(olderThanMs);
  for (const p of stale) {
    await store.finish(p.id, { status: 'failed', error: FAILED_MESSAGE });
    if (p.credits_charged > 0 && !p.credits_refunded) {
      try {
        await refund(p);
        await store.markRefunded(p.id);
      } catch (err) {
        log(`[keyword-plan] refund failed for stale plan ${p.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (stale.length) log(`[keyword-plan] ${stale.length} stale plan(s) marked failed`);
  return stale.length;
}

// ---------- what users see ----------

export const PAGE_TYPE_LABELS = Object.freeze({
  service: 'Service page',
  local_article: 'Local article',
  wider_article: 'Article',
});

export const STAGE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  finding: 'Finding the searches your customers make…',
  checking: 'Checking page one of Google for your service pages…',
  articles: 'Service pages ready. Checking page one for the articles…',
  done: 'Ready',
});

export interface PlanItemView {
  id: number;
  position: number;
  page_type: PlanItemRow['page_type'];
  page_label: string;
  main_keyword: string;
  supporting: string[];
  demand_label: string;
  outline: string[];
  local_details: string[];
  /** Service pages: the firms in Google's map for this search (the Google Business to-do). */
  map_firms: Array<{ name: string; rating: number | null; reviews: number | null }>;
  status: PlanItemRow['status'];
  written: boolean;
  published_url: string | null;
  can_write: boolean;
  /** 1–5: the page's place in "Start here" (the first pages to write); null when not in it. */
  start_here: number | null;
  /** "Write this page": the wizard's Target town, preselected (postTown). */
  post_town: string | null;
  post_not_about_location: boolean;
  /** Articles already written for this page or its main keyword, newest first (keyword-plan-articles.ts). */
  articles: PlanArticle[];
}

export interface PlanView {
  id: number;
  created_at: string;
  status: PlanRow['status'];
  stage: string | null;
  stage_label: string | null;
  seed: string;
  area_label: string | null;
  credits_charged: number;
  credits_refunded: boolean;
  error: string | null;
  /** BUSINESS_MISMATCH: the plugin shows it as a popup with a link to Business details. */
  error_code: 'BUSINESS_MISMATCH' | null;
  /** A plain-words note on how the plan was found, when there is something to say (planNote). */
  note: string | null;
  /** The "Start here" pages' ids, first to write first (3–5 pages, all checked on Google). */
  start_here: number[];
  items: PlanItemView[];
}

/** Fewer pages than this on a finished plan: the plan says the data was thin rather than padding it. */
export const SHORT_PLAN_PAGES = 3;

/**
 * What the user should know about how a finished plan was found: the seed was widened (nobody
 * searches it in those words), and/or the plan is short because search data is thin. Null otherwise.
 */
export function planNote(plan: Pick<PlanRow, 'status' | 'seed' | 'stats'>): string | null {
  if (plan.status !== 'ready') return null;
  const stats = (plan.stats ?? {}) as { pages?: number; widened?: { phrases?: string[] }; town_pages_held?: Array<{ towns?: string[] }> };
  const parts: string[] = [];
  const phrases = (stats.widened?.phrases ?? []).slice(0, 3);
  if (stats.widened) {
    parts.push(
      phrases.length
        ? `Few people search "${plan.seed}" in those words, so this plan also uses the searches people make for it, such as ${phrases.map((p) => `"${p}"`).join(', ')}.`
        : `Few people search "${plan.seed}" in those words, so this plan also uses related searches people make.`,
    );
  }
  const held = [...new Set((stats.town_pages_held ?? []).flatMap((h) => h.towns ?? []))].map(titleCase);
  if (held.length) {
    const named = held.length > 3 ? `${held.slice(0, 3).join(', ')} and ${held.length - 3} more` : held.join(held.length === 2 ? ' and ' : ', ');
    parts.push(
      `Searches naming ${named} are covered by the pages below, not by pages of their own: a town page needs real local proof. ` +
        'To get one, add your work in that town (jobs done, reviews or an office there) to Proof in Business details, then make a new plan.',
    );
  }
  if (typeof stats.pages === 'number' && stats.pages < SHORT_PLAN_PAGES) {
    parts.push(`There is little search data for this service, so the plan is short (${stats.pages} ${stats.pages === 1 ? 'page' : 'pages'}). Nothing unrelated was added to fill it.`);
  }
  return parts.length ? parts.join(' ') : null;
}

const titleCase = (t: string) => t.replace(/\b[a-z]/g, (c) => c.toUpperCase());

/**
 * The Target town to preselect when the wizard opens for a page (31 Dec 2026), from a towns area:
 *   - the main keyword names one of the area's towns → that town;
 *   - it names another town (one with local proof) → none, the user chooses;
 *   - an article for a wider topic → "Not about a specific location";
 *   - otherwise the business city (the area's first town).
 * Returned exactly as the area lists it, which is the wizard's own town list.
 */
export function postTown(area: unknown, item: Pick<PlanItemRow, 'main_keyword' | 'page_type'>): { town: string | null; not_about_location: boolean } {
  const a = (area && typeof area === 'object' ? area : {}) as { kind?: unknown; towns?: unknown };
  const towns = a.kind === 'towns' && Array.isArray(a.towns) ? a.towns.filter((t): t is string => typeof t === 'string' && t.trim() !== '') : [];
  if (!towns.length) return { town: null, not_about_location: false };
  const named = placesInKeyword(item.main_keyword).filter((m) => m.kind === 'town').map((m) => m.text);
  if (named.length) return { town: towns.find((t) => named.includes(normalizePlace(t.split(',')[0]))) ?? null, not_about_location: false };
  if (item.page_type === 'wider_article') return { town: null, not_about_location: true };
  return { town: towns[0], not_about_location: false };
}

export function planItemView(i: PlanItemRow, area?: unknown, articles: PlanArticle[] = []): PlanItemView {
  const where = postTown(area, i);
  return {
    id: i.id,
    position: i.position,
    page_type: i.page_type,
    page_label: PAGE_TYPE_LABELS[i.page_type as keyof typeof PAGE_TYPE_LABELS] ?? 'Article',
    main_keyword: i.main_keyword,
    supporting: i.supporting,
    demand_label: i.demand_label,
    outline: i.outline,
    local_details: i.local_details,
    map_firms: i.map_firms,
    status: i.status,
    written: i.generation_id !== null,
    published_url: i.published_url,
    can_write: i.status !== 'dismissed',
    start_here: typeof i.score_parts?.start_here === 'number' ? i.score_parts.start_here : null,
    post_town: where.town,
    post_not_about_location: where.not_about_location,
    articles,
  };
}

export function planView(plan: PlanRow, items: PlanItemRow[], articles?: ReadonlyMap<number, PlanArticle[]>): PlanView {
  return {
    id: plan.id,
    created_at: plan.created_at,
    status: plan.status,
    stage: plan.stage,
    stage_label: plan.status === 'running' ? (STAGE_LABELS[plan.stage ?? 'finding'] ?? null) : null,
    seed: plan.seed,
    area_label: plan.area_label,
    credits_charged: plan.credits_charged,
    credits_refunded: plan.credits_refunded,
    error: plan.error,
    error_code: planErrorCode(plan.error),
    note: planNote(plan),
    start_here: items
      .filter((i) => typeof i.score_parts?.start_here === 'number' && i.status !== 'dismissed')
      .sort((a, b) => (a.score_parts!.start_here ?? 0) - (b.score_parts!.start_here ?? 0))
      .map((i) => i.id),
    items: items.map((i) => planItemView(i, plan.service_area, articles?.get(i.id))),
  };
}
