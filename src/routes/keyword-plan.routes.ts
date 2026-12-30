/**
 * Live wiring for keyword plans (handler: keyword-plan.handler.ts).
 *
 *   /api/v1/keyword-finder/site/plans   plugin auth (mounted by keyword-finder.routes.ts)
 *   /api/v1/keyword-plans               Supabase user (the CMS), mounted from v1.ts
 *
 * Credits: KEYWORD_PLAN_CHARGING=on charges priceOf('keywords') per plan (ISEO_COST_KEYWORDS,
 * 14 at launch). Off by default: keyword lists are free today, and the price is switched on with
 * the new Finder, on purpose, not by a deploy.
 *
 * Every 10 minutes, plans a restart interrupted are marked failed and their credits returned.
 */
import { Router } from 'express';
import { validateApiAccess } from '../middleware/apiAuth.middleware.js';
import { requireSupabaseUser } from '../middleware/supabaseAuth.middleware.js';
import { rateLimitPerUser } from '../middleware/rateLimit.middleware.js';
import { liveFinderSearchLog } from '../models/keyword-finder-searches.js';
import { finderSiteDailyLimit, liveFinderUsage } from '../models/keyword-finder-usage.js';
import { livePlanStore } from '../models/keyword-plans.js';
import sql from '../data/db.js';
import { ARTICLE_TYPES, GENERATIONS_READ } from '../services/keyword-data/keyword-plan-articles.js';
import { reserveCredits, refundCredits, ISEO_CREDIT_TYPE } from '../models/user.models.js';
import { priceOf } from '../services/credit-pricing.js';
import { getGeoService, getKeywordFinderService, getSerpClient, isKeywordFinderConfigured } from '../services/keyword-data/keyword-finder.default.js';
import { nearMeTermsFromEnv } from '../services/keyword-data/keyword-near-me.js';
import { createSerpSignalService } from '../services/keyword-data/serp-signal.service.js';
import { createCachedCheck, liveSerpCache } from '../services/keyword-data/keyword-serp-cache.js';
import { createModelPlacement } from '../services/keyword-data/keyword-plan-grouping.js';
import { relevanceModel } from '../services/keyword-data/keyword-relevance.default.js';
import { getRankTracker } from '../services/keyword-data/rank-tracker.default.js';
import { sweepStalePlans } from '../services/keyword-data/keyword-plan.runner.js';
import { createKeywordPlanAdminRouter, createKeywordPlanSiteRouter, createKeywordPlanUserRouter } from './keyword-plan.handler.js';
import { requireAdmin } from '../middleware/adminAuth.middleware.js';

export function planChargingOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.KEYWORD_PLAN_CHARGING ?? '').trim().toLowerCase() === 'on';
}

export const sitePlanRouter = createKeywordPlanSiteRouter({
  auth: validateApiAccess,
  rateLimit: rateLimitPerUser({ limit: 3, windowMs: 60_000, keyPrefix: 'keyword-plan-site', message: 'Too many keyword plans. Please wait a minute and try again.' }),
  finder: getKeywordFinderService,
  geo: getGeoService,
  configured: isKeywordFinderConfigured,
  usage: () => liveFinderUsage(),
  dailyLimit: () => finderSiteDailyLimit(),
  nearMeTerms: () => nearMeTermsFromEnv(),
  searches: () => liveFinderSearchLog(),
  store: livePlanStore,
  checker: (where) => createCachedCheck({ serp: createSerpSignalService({ client: getSerpClient() }), cache: liveSerpCache() }, where),
  placer: (ctx) => createModelPlacement({ model: relevanceModel(), ctx }),
  billing: {
    price: () => (planChargingOn() ? priceOf('keywords') : 0),
    reserve: async (userId, amount, reason, websiteId) => (await reserveCredits(userId, ISEO_CREDIT_TYPE, amount, reason, websiteId)).ok,
    refund: (userId, amount, reason, websiteId) => refundCredits(userId, ISEO_CREDIT_TYPE, amount, reason, websiteId),
  },
  track: async (t) => (await getRankTracker().addTarget({ ...t, language_code: 'en' })).id ?? null,
  untrack: (id) => getRankTracker().removeTarget(id),
  articles: async (websiteId) => {
    const rows = await sql`
      SELECT id, created_at, parameters FROM user_generations
      WHERE website_id = ${websiteId} AND status = 'success' AND type = ANY(${[...ARTICLE_TYPES]})
      ORDER BY id DESC LIMIT ${GENERATIONS_READ}`;
    return rows.map((r) => ({ id: Number(r.id), created_at: new Date(r.created_at as string).toISOString(), parameters: (r.parameters as string | null) ?? null }));
  },
});

/** Admin plan tester (mounted at /keyword-finder/plans): real plans, no credits, no daily cap. */
export const adminPlanRouter = createKeywordPlanAdminRouter({
  auth: requireAdmin,
  configured: isKeywordFinderConfigured,
  finder: getKeywordFinderService,
  geo: getGeoService,
  nearMeTerms: () => nearMeTermsFromEnv(),
  searches: () => liveFinderSearchLog(),
  store: livePlanStore,
  checker: (where) => createCachedCheck({ serp: createSerpSignalService({ client: getSerpClient() }), cache: liveSerpCache() }, where),
  placer: (ctx) => createModelPlacement({ model: relevanceModel(), ctx }),
});

const userRouter = Router();
userRouter.use('/', createKeywordPlanUserRouter({ auth: requireSupabaseUser as never, store: livePlanStore }));
export default userRouter;

let sweeping: NodeJS.Timeout | null = null;
/** Started once from keyword-finder.routes.ts. Unref'd: it never keeps a test process alive. */
export function startPlanHousekeeping(): void {
  if (sweeping || process.env.NODE_ENV === 'test') return;
  const run = () =>
    void sweepStalePlans(livePlanStore(), (p) => refundCredits(p.user_id, ISEO_CREDIT_TYPE, p.credits_charged, `Keyword plan ${p.id} interrupted`, p.website_id)).catch((err) =>
      console.warn(`[keyword-plan] housekeeping failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  sweeping = setInterval(run, 10 * 60_000);
  sweeping.unref();
  setTimeout(run, 60_000).unref();
}
