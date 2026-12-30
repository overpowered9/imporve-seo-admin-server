/**
 * Keyword plans API (handler; keyword-plan.routes.ts does the live wiring).
 *
 * Plugin (x-api-key + x-site-code, like /keyword-finder/site/discover):
 *   POST /api/v1/keyword-finder/site/plans                      start a plan → 202 { plan_id }
 *   GET  /api/v1/keyword-finder/site/plans                      this site's plans
 *   GET  /api/v1/keyword-finder/site/plans/:id                  one plan with its pages (poll while running)
 *   POST /api/v1/keyword-finder/site/plans/items/:itemId/status { status: dismissed | suggested }
 *   POST /api/v1/keyword-finder/site/plans/items/:itemId/published { url } → rank tracking at the business's location
 *   POST /api/v1/keyword-finder/site/plans/published        { generation_id, url }: the same, found by the article
 *                                                            (the plugin's post knows its article, not its page)
 *
 * CMS (Supabase user):
 *   GET  /api/v1/keyword-plans                                  the user's plans, every site
 *   GET  /api/v1/keyword-plans/:id                              one plan
 *
 * A plan is one search: it counts against the site's daily searches (D13), and costs
 * priceOf('keywords') credits when KEYWORD_PLAN_CHARGING=on (decided: 14 at launch). Credits are
 * reserved before any paid call and given back when the plan fails or finds nothing.
 */
import { matchArticles, type GenerationLite, type PlanArticle } from '../services/keyword-data/keyword-plan-articles.js';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { validationErrorBody } from './keyword-metrics.handler.js';
import {
  FINDER_DAILY_LIMIT_CODE,
  FINDER_DAILY_LIMIT_MESSAGE,
  recordSearch,
  serviceAreaFromRequest,
  siteDiscoverRequestSchema,
  type KeywordFinderSiteDeps,
} from './keyword-finder.handler.js';
import { areaEstimateFor, describeServiceArea, placeFilterFor, resolveServiceArea } from '../services/keyword-data/keyword-service-area.js';
import { ignoreWordsFor, placesInKeyword } from '../services/keyword-data/keyword-clean.js';
import type { PlanArea, PlaceLeftovers } from '../services/keyword-data/keyword-plan.js';
import { planView, runPlan, type PlanCharge } from '../services/keyword-data/keyword-plan.runner.js';
import type { BuildPlanDeps } from '../services/keyword-data/keyword-plan.js';
import { DeleteUnavailableError, type PlanStore } from '../models/keyword-plans.js';
import { searchRecordFromResult, type SearchMeta } from '../models/keyword-finder-searches.js';
import type { BusinessContext } from '../services/keyword-data/keyword-relevance.js';
import { FINDER_DEFAULTS, type FinderResult } from '../services/keyword-data/keyword-finder.service.js';

/**
 * The search behind a plan: a list, as on the site, but not cut to 100 (26 Dec 2026). Up to
 * FINDER_DEFAULTS.planLimit related keywords and all of Google's ideas; cleaning and the relevance
 * check decide what stays, and the whole list is saved with the plan.
 */
export const PLAN_SEARCH = Object.freeze({ mode: 'list' as const, limit: FINDER_DEFAULTS.planLimit });
import { findPlace } from '../services/geo-data/us-places.js';
import { normalizePlace, parseTown, stateName } from '../services/search-data/towns.js';

export const PLAN_INSUFFICIENT_CODE = 'INSUFFICIENT_CREDITS';

export interface KeywordPlanSiteDeps extends Pick<KeywordFinderSiteDeps, 'auth' | 'rateLimit' | 'finder' | 'geo' | 'configured' | 'usage' | 'dailyLimit' | 'nearMeTerms' | 'searches'> {
  store: () => PlanStore;
  /** The cached page-one check for one place (keyword-serp-cache.ts). */
  checker: (where: { location_code: number; location_coordinate?: string | null; language_code?: string }) => { check: BuildPlanDeps['check']; spent: () => number };
  /** The grouping call for one business (keyword-plan-grouping.ts). Absent → grouping by words. */
  placer?: (ctx: BusinessContext) => PlaceLeftovers;
  /** Credits. Absent or price 0 → plans are free. */
  billing?: {
    price: () => number;
    reserve: (userId: number, amount: number, reason: string, websiteId: number) => Promise<boolean>;
    refund: (userId: number, amount: number, reason: string, websiteId: number) => Promise<void>;
  };
  /** Rank tracking for a published page. */
  track?: (t: { domain: string; keyword: string; location_code: number; label: string }) => Promise<number | null>;
  /** Stop tracking a target (a deleted plan's pages that no other plan tracks). */
  untrack?: (targetId: number) => Promise<void>;
  /** Runs the plan after the response (tests pass one that awaits). */
  background?: (job: () => Promise<void>) => void;
  /** The site's article generations, newest first: what each page already has (keyword-plan-articles.ts). */
  articles?: (websiteId: number) => Promise<GenerationLite[]>;
  log?: (l: string) => void;
}

const statusSchema = z.object({ status: z.enum(['dismissed', 'suggested']) });
const articlesSchema = z.object({ keywords: z.array(z.string().trim().max(255)).max(500) });
const publishedSchema = z.object({ url: z.string().trim().url().max(600) });
const publishedByGenerationSchema = z.object({ generation_id: z.number().int().positive(), url: z.string().trim().url().max(600) });
const idParam = (v: unknown) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** Where in the service area a plan is about, for page one and the local details. */
export function planAreaFor(countryIso: string, area: ReturnType<typeof serviceAreaFromRequest>, resolvedLabel: string | null, stateHint?: string, proof?: string): PlanArea {
  const towns = area.kind === 'towns' ? area.towns.map((t) => parseTown(t, stateHint ?? null).town).filter(Boolean) : [];
  const states = new Set<string>();
  if (area.kind === 'statewide') for (const s of area.states) { const n = stateName(s); if (n) states.add(n); }
  if (area.kind === 'towns') {
    for (const t of area.towns) { const n = parseTown(t, stateHint ?? null).state; if (n) states.add(n); }
  }
  return {
    label: resolvedLabel,
    filter: placeFilterFor(countryIso, area, stateHint ?? null),
    town_names: towns,
    state_names: [...states],
    proof_towns: proofTowns(area, stateHint, proof),
  };
}

/**
 * The towns the business has local proof for (30 Dec 2026): the business city (where it is), and
 * every town its Business details "Proof" names ("200 jobs in Santa Fe and Los Alamos"). Only these
 * get a page of their own (keyword-plan.ts, change 6).
 */
export function proofTowns(area: ReturnType<typeof serviceAreaFromRequest>, stateHint?: string, proof?: string): string[] {
  const out = new Set<string>();
  const city = area.towns[0] ? parseTown(area.towns[0], stateHint ?? null).town : '';
  if (city) out.add(normalizePlace(city));
  for (const m of placesInKeyword(proof ?? '')) if (m.kind === 'town') out.add(m.text);
  return [...out].filter(Boolean);
}

/** The business city's Census point, "lat,lon,radius" (US towns areas only). */
export function businessCoordinate(countryIso: string, area: ReturnType<typeof serviceAreaFromRequest>, stateHint?: string): string | null {
  if (countryIso.toLowerCase() !== 'us' || !area.towns.length) return null;
  const p = findPlace(area.towns[0], stateHint ?? null);
  return p ? `${p.lat.toFixed(6)},${p.lon.toFixed(6)},10000` : null;
}

type PlanBody = z.infer<typeof siteDiscoverRequestSchema>;
type StartDeps = Pick<KeywordPlanSiteDeps, 'finder' | 'geo' | 'searches' | 'store' | 'checker' | 'placer' | 'nearMeTerms' | 'background' | 'log'>;

/** Everything a plan's search and page-one checks are built from: one place, so the benchmark (src/scripts/keyword-plan-bench.ts) runs exactly what a real plan runs. */
export interface PlanInputs {
  serviceArea: ReturnType<typeof serviceAreaFromRequest>;
  areaLabel: string | null;
  /** Where page one is checked from (the business city), and the rank-tracking location. */
  where: { location_code: number; location_coordinate: string | null; language_code?: string };
  discover: DiscoverParams;
  planArea: PlanArea;
  ignoreWords: ReadonlySet<string>;
}

type DiscoverParams = Parameters<ReturnType<KeywordPlanSiteDeps['finder']>['discover']>[0];

export async function planInputs(deps: Pick<KeywordPlanSiteDeps, 'geo' | 'nearMeTerms'>, body: PlanBody): Promise<PlanInputs> {
  const area = serviceAreaFromRequest(body);
  const country = await deps.geo().countryLocationCode(body.country_iso);
  const resolved = await resolveServiceArea(deps.geo(), body.country_iso, area, body.state_hint);
  const codes = resolved.volume_location_codes;
  return {
    serviceArea: area,
    areaLabel: resolved.label,
    where: { location_code: resolved.serp_location_code ?? country, location_coordinate: businessCoordinate(body.country_iso, area, body.state_hint), language_code: body.language_code },
    discover: {
      seed: body.seed,
      country_iso: body.country_iso,
      country_location_code: country,
      location_code: codes.length === 1 ? codes[0] : undefined,
      location_codes: codes.length > 1 ? codes : undefined,
      serp_location_code: resolved.serp_location_code ?? undefined,
      area_estimate: areaEstimateFor(body.country_iso, resolved, body.state_hint) ?? undefined,
      place_filter: placeFilterFor(body.country_iso, area, body.state_hint) ?? undefined,
      google_ideas: { location_code: resolved.serp_location_code ?? codes[0] ?? country },
      language_code: body.language_code,
      mode: PLAN_SEARCH.mode,
      limit: PLAN_SEARCH.limit,
      large: true,
      // The plan runs its own page-one checks (mobile, cached), per page rather than per row.
      serp_check: 'off',
      business: body.business,
      near_me_terms: deps.nearMeTerms?.(),
      // A service named in words nobody searches is looked for again (plans only; the Finders never widen).
      widen_thin_seed: true,
    },
    planArea: planAreaFor(body.country_iso, area, resolved.label, body.state_hint, body.proof),
    ignoreWords: ignoreWordsFor(body.seed, body.business?.niche, body.business?.business_type),
  };
}

/**
 * Create the plan row and run the plan in the background (site and admin alike). Returns the plan
 * id, or null when it could not start (nothing paid was called yet).
 */
export async function startPlan(
  deps: StartDeps,
  body: PlanBody,
  ctx: { userId: number; websiteId: number; source: 'site' | 'admin'; price: number; charge: PlanCharge | null; onResult?: (r: FinderResult, planId: number) => void },
): Promise<number | null> {
  const { finder, searches, store } = deps;
  const log = deps.log ?? ((l: string) => console.log(l));
  const background = deps.background ?? ((job) => void job());
  let planId: number;
  let inputs: PlanInputs;
  try {
    inputs = await planInputs(deps, body);
    planId = await store().create({
      user_id: ctx.userId,
      website_id: ctx.websiteId,
      seed: body.seed,
      country_iso: body.country_iso,
      service_area: inputs.serviceArea,
      area_label: inputs.areaLabel,
      business: body.business ?? null,
      credits_charged: ctx.price,
      rank_location_code: inputs.where.location_code,
    });
  } catch (err) {
    log(`[keyword-plan] could not start: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const area = inputs.serviceArea;

  const started = Date.now();
  const checker = deps.checker(inputs.where);
  const meta = (): SearchMeta => ({
    source: ctx.source,
    website_id: ctx.websiteId || null,
    user_id: ctx.userId || null,
    seed: body.seed,
    country_iso: body.country_iso,
    requested_town: `plan ${planId}: ${describeServiceArea(area)}`,
    requested_location_code: inputs.discover.location_code ?? inputs.discover.location_codes?.[0] ?? null,
    mode: PLAN_SEARCH.mode,
    list_limit: PLAN_SEARCH.limit,
    serp_check: 'off',
    business: body.business ?? null,
    duration_ms: Date.now() - started,
  });
  background(() =>
    runPlan(planId, {
      store: store(),
      discover: () => finder().discover(inputs.discover),
      onResult: (result) => {
        recordSearch(searches, () => searchRecordFromResult(meta(), result), log);
        ctx.onResult?.(result, planId);
      },
      area: inputs.planArea,
      check: checker.check,
      checkSpent: checker.spent,
      place: deps.placer && body.business ? deps.placer(body.business) : undefined,
      business: body.business ?? null,
      ignoreWords: inputs.ignoreWords,
      charge: ctx.charge,
      log,
    }),
  );
  return planId;
}

export function createKeywordPlanSiteRouter(deps: KeywordPlanSiteDeps): Router {
  const { auth, rateLimit, configured, usage, dailyLimit, store, log = (l: string) => console.log(l) } = deps;
  const router = Router();
  const guards: RequestHandler[] = rateLimit ? [auth, rateLimit] : [auth];
  const who = (req: unknown) => {
    const r = req as { website?: { id?: number; domain?: string }; user?: { id?: number } };
    return { websiteId: Number(r.website?.id ?? 0), userId: Number(r.user?.id ?? 0), domain: String(r.website?.domain ?? '') };
  };

  router.post('/', ...guards, async (req, res) => {
    if (!configured()) {
      res.status(503).json({ success: false, error: 'Keyword plans are not available right now.', code: 'KEYWORD_FINDER_NOT_CONFIGURED' });
      return;
    }
    const parsed = siteDiscoverRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(validationErrorBody(parsed.error));
      return;
    }
    const body = parsed.data;
    const { websiteId, userId } = who(req);
    if (!websiteId || !userId) {
      res.status(401).json({ success: false, error: 'This site is not connected.', code: 'NOT_CONNECTED' });
      return;
    }

    const limit = dailyLimit();
    let reservation: { used: number; usageDate: string } | null;
    try {
      reservation = await usage().reserve(websiteId, limit);
    } catch (err) {
      log(`[keyword-plan] daily cap check failed, refusing: ${err instanceof Error ? err.message : String(err)}`);
      res.status(503).json({ success: false, error: 'Keyword plans are unavailable right now. Please try again shortly.', code: 'KEYWORD_FINDER_UNAVAILABLE' });
      return;
    }
    if (!reservation) {
      res.status(429).json({ success: false, error: FINDER_DAILY_LIMIT_MESSAGE, code: FINDER_DAILY_LIMIT_CODE, limit });
      return;
    }

    // Refused before any paid call (no credits, could not start): the day's search is given back.
    const releaseDay = () => usage().release(websiteId, reservation!.usageDate).catch(() => {});
    const price = deps.billing ? Math.max(0, Math.round(deps.billing.price())) : 0;
    if (price > 0) {
      const ok = await deps.billing!.reserve(userId, price, `Keyword plan: ${body.seed.slice(0, 150)}`, websiteId).catch((err) => {
        log(`[keyword-plan] credit reserve failed: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
      if (ok === null) {
        await releaseDay();
        res.status(503).json({ success: false, error: 'Keyword plans are unavailable right now. Please try again shortly.', code: 'KEYWORD_FINDER_UNAVAILABLE' });
        return;
      }
      if (!ok) {
        await releaseDay();
        res.status(402).json({ success: false, error: `A keyword plan costs ${price} credits. Add credits to make one.`, code: PLAN_INSUFFICIENT_CODE, credits_needed: price });
        return;
      }
    }
    const charge: PlanCharge | null =
      price > 0 ? { user_id: userId, website_id: websiteId, amount: price, refund: (why) => deps.billing!.refund(userId, price, why, websiteId) } : null;

    const started = await startPlan(deps, body, { userId, websiteId, source: 'site', price, charge });
    if (!started) {
      if (charge) await charge.refund('Keyword plan could not start').catch(() => {});
      await releaseDay();
      res.status(500).json({ success: false, error: 'The plan could not be started. Please try again.', code: 'KEYWORD_PLAN_ERROR' });
      return;
    }
    res.status(202).json({ success: true, data: { plan_id: started, status: 'running', credits_charged: price } });
  });

  router.get('/', auth, async (req, res) => {
    const { websiteId } = who(req);
    try {
      const plans = await store().list({ website_id: websiteId }, 100);
      res.json({
        success: true,
        data: plans.map((p) => ({
          id: p.id, created_at: p.created_at, status: p.status, seed: p.seed, area_label: p.area_label,
          pages: p.items, written: p.generated, published: p.published, credits_charged: p.credits_charged,
        })),
      });
    } catch (err) {
      log(`[keyword-plan] list failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ success: false, error: 'Could not load your plans.' });
    }
  });

  router.get('/:id', auth, async (req, res) => {
    const id = idParam(req.params.id);
    if (!id) {
      res.status(404).json({ success: false, error: 'Plan not found.' });
      return;
    }
    const { websiteId } = who(req);
    const got = await store().get(id, { website_id: websiteId }).catch(() => null);
    if (!got) {
      res.status(404).json({ success: false, error: 'Plan not found.' });
      return;
    }
    // What is already written for each page; never stops the plan from showing.
    let articles: Map<number, PlanArticle[]> | undefined;
    if (deps.articles && got.plan.status !== 'running' && got.items.length) {
      try {
        articles = matchArticles(got.items, await deps.articles(websiteId));
      } catch (err) {
        log(`[keyword-plan] articles for plan ${id} not read: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    res.json({ success: true, data: planView(got.plan, got.items, articles) });
  });

  // Delete a saved plan (migration 033): hidden, its posts untouched; tracking no other plan uses stops.
  router.delete('/:id', auth, async (req, res) => {
    const id = idParam(req.params.id);
    if (!id) {
      res.status(404).json({ success: false, error: 'Plan not found.' });
      return;
    }
    try {
      const done = await store().remove(id, { website_id: who(req).websiteId });
      if (!done) {
        res.status(404).json({ success: false, error: 'That plan was not found, or it is still being built.' });
        return;
      }
      for (const t of done.release) {
        await deps.untrack?.(t).catch((err) => log(`[keyword-plan] rank target ${t} not removed: ${err instanceof Error ? err.message : String(err)}`));
      }
      res.json({ success: true, data: { deleted: id } });
    } catch (err) {
      if (err instanceof DeleteUnavailableError) {
        res.status(503).json({ success: false, error: 'Deleting plans is not available yet. Please try again later.', code: 'PLAN_DELETE_UNAVAILABLE' });
        return;
      }
      log(`[keyword-plan] delete ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ success: false, error: 'The plan could not be deleted. Please try again.' });
    }
  });

  // What is already written for any keywords (a saved keyword list in the bulk wizard), in order.
  router.post('/articles', auth, async (req, res) => {
    const parsed = articlesSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'keywords must be a list of up to 500 keywords.' });
      return;
    }
    const keywords = parsed.data.keywords;
    if (!deps.articles || !keywords.length) {
      res.json({ success: true, data: { articles: keywords.map(() => []) } });
      return;
    }
    try {
      // Negative ids: a generation's plan page id is never negative, so only the keyword matches.
      const m = matchArticles(keywords.map((k, i) => ({ id: -(i + 1), main_keyword: k, generation_id: null })), await deps.articles(who(req).websiteId));
      res.json({ success: true, data: { articles: keywords.map((_, i) => m.get(-(i + 1)) ?? []) } });
    } catch (err) {
      log(`[keyword-plan] articles lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ success: false, error: 'Could not check which keywords already have articles.' });
    }
  });

  router.post('/items/:itemId/status', auth, async (req, res) => {
    const itemId = idParam(req.params.itemId);
    const parsed = statusSchema.safeParse(req.body ?? {});
    if (!itemId || !parsed.success) {
      res.status(400).json({ success: false, error: 'status must be "dismissed" or "suggested".' });
      return;
    }
    const ok = await store().setItemStatus(itemId, { website_id: who(req).websiteId }, parsed.data.status).catch(() => false);
    res.status(ok ? 200 : 404).json(ok ? { success: true } : { success: false, error: 'Page not found.' });
  });

  const publish = async (req: unknown, res: import('express').Response, itemId: number, url: string) => {
    const { websiteId, domain } = who(req);
    const item = await store().markPublished(itemId, { website_id: websiteId }, url, null).catch(() => null);
    if (!item) {
      res.status(404).json({ success: false, error: 'Page not found.' });
      return;
    }
    // Watch it rank where the business is (the plan's location), not nationally.
    if (deps.track) {
      try {
        const plan = await store().get(item.plan_id, { website_id: websiteId });
        const location = plan?.plan.rank_location_code ?? 2840;
        const targetId = await deps.track({ domain: domain || new URL(url).hostname, keyword: item.main_keyword, location_code: location, label: `plan ${item.plan_id}` });
        if (targetId) await store().markPublished(itemId, { website_id: websiteId }, url, targetId);
      } catch (err) {
        log(`[keyword-plan] rank tracking not added for item ${itemId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    res.json({ success: true });
  };

  router.post('/items/:itemId/published', auth, async (req, res) => {
    const itemId = idParam(req.params.itemId);
    const parsed = publishedSchema.safeParse(req.body ?? {});
    if (!itemId || !parsed.success) {
      res.status(400).json({ success: false, error: 'url must be the published page address.' });
      return;
    }
    await publish(req, res, itemId, parsed.data.url);
  });

  router.post('/published', auth, async (req, res) => {
    const parsed = publishedByGenerationSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'generation_id and url are required.' });
      return;
    }
    const itemId = await store().itemByGeneration(parsed.data.generation_id, { website_id: who(req).websiteId }).catch(() => null);
    if (!itemId) {
      // Not every article comes from a plan: nothing to do, and not an error.
      res.json({ success: true, data: { plan_item: null } });
      return;
    }
    await publish(req, res, itemId, parsed.data.url);
  });

  return router;
}

/** The CMS: a signed-in user's plans across their sites (read-only). */
export function createKeywordPlanUserRouter(deps: { auth: RequestHandler; store: () => PlanStore; log?: (l: string) => void }): Router {
  const router = Router();
  const log = deps.log ?? ((l: string) => console.log(l));
  const userOf = (req: unknown) => Number((req as { appUser?: { id?: number } }).appUser?.id ?? 0);

  router.get('/', deps.auth, async (req, res) => {
    try {
      const plans = await deps.store().list({ user_id: userOf(req) }, 50);
      res.json({
        success: true,
        data: plans.map((p) => ({
          id: p.id, created_at: p.created_at, website_id: p.website_id, status: p.status, seed: p.seed, area_label: p.area_label,
          pages: p.items, written: p.generated, published: p.published, credits_charged: p.credits_charged,
        })),
      });
    } catch (err) {
      log(`[keyword-plan] user list failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ success: false, error: 'Could not load your plans.' });
    }
  });

  router.get('/:id', deps.auth, async (req, res) => {
    const id = idParam(req.params.id);
    const got = id ? await deps.store().get(id, { user_id: userOf(req) }).catch(() => null) : null;
    if (!got) {
      res.status(404).json({ success: false, error: 'Plan not found.' });
      return;
    }
    res.json({ success: true, data: { ...planView(got.plan, got.items), website_id: got.plan.website_id } });
  });

  return router;
}

/**
 * Admin (requireAdmin), for testing plans from the admin panel:
 *   POST /api/v1/keyword-finder/plans        the same body as the plugin's → 202 { plan_id }. A real
 *                                            plan: every paid call runs, but no credits and no daily cap.
 *   GET  /api/v1/keyword-finder/plans        every plan (admin tests and real sites), newest first
 *   GET  /api/v1/keyword-finder/plans/:id    one plan with every figure: score parts, chance, page-one
 *                                            evidence, costs, what the user sees, and (for plans made
 *                                            here since the last restart) the full search behind it
 */
export interface KeywordPlanAdminDeps extends StartDeps {
  auth: RequestHandler;
  configured: () => boolean;
}


export function createKeywordPlanAdminRouter(deps: KeywordPlanAdminDeps): Router {
  const router = Router();
  const log = deps.log ?? ((l: string) => console.log(l));

  router.post('/', deps.auth, async (req, res) => {
    if (!deps.configured()) {
      res.status(503).json({ success: false, error: 'Keyword data is not configured on this server.', code: 'KEYWORD_FINDER_NOT_CONFIGURED' });
      return;
    }
    const parsed = siteDiscoverRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(validationErrorBody(parsed.error));
      return;
    }
    const id = await startPlan(deps, parsed.data, {
      userId: 0,
      websiteId: 0,
      source: 'admin',
      price: 0,
      charge: null,
    });
    if (!id) {
      res.status(500).json({ success: false, error: 'The plan could not be started.', code: 'KEYWORD_PLAN_ERROR' });
      return;
    }
    res.status(202).json({ success: true, data: { plan_id: id, status: 'running' } });
  });

  router.get('/', deps.auth, async (_req, res) => {
    try {
      const plans = await deps.store().list({}, 50);
      res.json({
        success: true,
        data: plans.map((p) => ({
          id: p.id, created_at: p.created_at, finished_at: p.finished_at, status: p.status, stage: p.stage, error: p.error,
          source: p.website_id ? 'site' : 'admin', website_id: p.website_id || null, user_id: p.user_id || null,
          seed: p.seed, area_label: p.area_label, pages: p.items, written: p.generated, published: p.published,
          credits_charged: p.credits_charged, credits_refunded: p.credits_refunded,
          dataforseo_cost_usd: p.dataforseo_cost_usd, ai_cost_usd: p.ai_cost_usd,
        })),
      });
    } catch (err) {
      log(`[keyword-plan] admin list failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ success: false, error: 'Could not load plans.' });
    }
  });

  router.get('/:id', deps.auth, async (req, res) => {
    const id = idParam(req.params.id);
    const got = id ? await deps.store().get(id, {}).catch(() => null) : null;
    if (!got) {
      res.status(404).json({ success: false, error: 'Plan not found.' });
      return;
    }
    res.json({
      success: true,
      data: {
        plan: { ...got.plan, source: got.plan.website_id ? 'site' : 'admin' },
        items: got.items,
        user_view: planView(got.plan, got.items),
        search: await deps.store().getSearch(got.plan.id).catch(() => null),
      },
    });
  });

  return router;
}
