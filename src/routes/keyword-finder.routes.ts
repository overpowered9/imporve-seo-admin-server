/**
 * Live wiring for the Keyword Finder API (handler: keyword-finder.handler.ts).
 *
 *   GET  /api/v1/keyword-finder/locations        requireAdmin
 *   POST /api/v1/keyword-finder/discover         requireAdmin (full table + user_view)
 *   GET  /api/v1/keyword-finder/searches         requireAdmin: recent searches + cost summary
 *   GET  /api/v1/keyword-finder/searches/:id     requireAdmin: one search with its stored results
 *   /api/v1/keyword-finder/site/plans/*          plugin auth: keyword plans (keyword-plan.handler.ts)
 *   /api/v1/keyword-finder/plans/*               requireAdmin: the plan tester (real plans, no credits)
 *   POST /api/v1/keyword-finder/site/discover    plugin auth (x-api-key + x-site-code): the USER
 *                                                view only, capped per site per day (D13)
 *
 * Every discover, admin or site, ok or failed, is written to the search log (migration 030)
 * after the response is sent; a log failure never fails the search.
 *
 * Mounted from v1.ts. The admin routes are the panel where the tool is proven and tuned; the site
 * route is what plugin users get (changes 2 to 5, Nathan, 23 Nov 2026).
 */
import { Router } from 'express';
import { requireAdmin } from '../middleware/adminAuth.middleware.js';
import { validateApiAccess } from '../middleware/apiAuth.middleware.js';
import { rateLimitPerUser } from '../middleware/rateLimit.middleware.js';
import { liveFinderSearchLog } from '../models/keyword-finder-searches.js';
import { finderSiteDailyLimit, liveFinderUsage } from '../models/keyword-finder-usage.js';
import {
  getGeoService,
  getKeywordFinderService,
  isKeywordFinderConfigured,
} from '../services/keyword-data/keyword-finder.default.js';
import { nearMeTermsFromEnv } from '../services/keyword-data/keyword-near-me.js';
import { createKeywordFinderRouter, createKeywordFinderSiteRouter } from './keyword-finder.handler.js';
import { adminPlanRouter, sitePlanRouter, startPlanHousekeeping } from './keyword-plan.routes.js';

const adminRouter = createKeywordFinderRouter({
  auth: requireAdmin,
  finder: getKeywordFinderService,
  geo: getGeoService,
  configured: isKeywordFinderConfigured,
  searches: () => liveFinderSearchLog(),
});

const siteRouter = createKeywordFinderSiteRouter({
  auth: validateApiAccess,
  rateLimit: rateLimitPerUser({
    limit: 3,
    windowMs: 60_000,
    keyPrefix: 'keyword-finder-site',
    message: 'Too many keyword searches. Please wait a minute and try again.',
  }),
  finder: getKeywordFinderService,
  geo: getGeoService,
  configured: isKeywordFinderConfigured,
  usage: () => liveFinderUsage(),
  dailyLimit: () => finderSiteDailyLimit(),
  nearMeTerms: () => nearMeTermsFromEnv(),
  searches: () => liveFinderSearchLog(),
});

const router = Router();
// Keyword plans (keyword-plan.routes.ts), then the site router, so /site/discover is never taken for an admin path.
router.use('/site/plans', sitePlanRouter);
router.use('/plans', adminPlanRouter);
router.use('/site', siteRouter);
startPlanHousekeeping();
router.use('/', adminRouter);

export default router;
