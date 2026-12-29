/**
 * The Keyword Finder admin API (handler only; keyword-finder.routes.ts does the live wiring).
 *
 *   GET  /api/v1/keyword-finder/locations?country=us&q=austin   requireAdmin. Free, cached.
 *   POST /api/v1/keyword-finder/discover                        requireAdmin. Paid.
 *
 * Admin-only on purpose. This is the panel where the tool is proven and tuned before any of it is
 * exposed to a plugin site: every call spends DataForSEO money, and the thresholds behind the
 * traffic lights are still being calibrated. The plugin-facing route comes after that, with its
 * own auth and its own credit decision.
 *
 * Error mapping is shared with the metrics route so a client sees the same `code` for the same
 * provider failure on either endpoint.
 *
 * Changes 2 to 5 (Nathan, 23 Nov 2026) add the plugin-facing route (createKeywordFinderSiteRouter):
 *
 *   POST /api/v1/keyword-finder/site/discover   plugin auth (x-api-key + x-site-code). Paid.
 *
 * It runs the same search and answers with the USER view only (keyword-finder-user.ts): keyword,
 * verdict, one-line reason, long-tail flag, can_write and the Business Profile tip. No volume,
 * difficulty, intent, score or cost is sent (changes 3 and 5). Capped per site per UTC day (D13).
 * The admin route also returns `user_view`, so the admin's "Preview as user" shows the same thing.
 */
import { Router, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { languageCodeSchema, keywordDataErrorResponse, validationErrorBody } from './keyword-metrics.handler.js';
import type { FinderMode, FinderResult } from '../services/keyword-data/keyword-finder.service.js';
import { FINDER_DEFAULTS, type AreaEstimateInput } from '../services/keyword-data/keyword-finder.service.js';
import type { PlaceFilterArea } from '../services/keyword-data/keyword-clean.js';
import type { GeoService, GeoStep } from '../services/keyword-data/keyword-geo.service.js';
import { toUserView } from '../services/keyword-data/keyword-finder-user.js';
import { NEAR_ME_TERMS_DEFAULT } from '../services/keyword-data/keyword-near-me.js';
import {
  SERVICE_AREA_LIMITS,
  areaEstimateFor,
  placeFilterFor,
  describeServiceArea,
  resolveServiceArea,
  resolveSiteLocation,
  type ResolvedServiceArea,
  type ServiceAreaInput,
} from '../services/keyword-data/keyword-service-area.js';
import type { FinderUsageStore } from '../models/keyword-finder-usage.js';
import {
  searchRecordFromError,
  searchRecordFromResult,
  type FinderSearchLog,
  type SearchMeta,
  type SearchRecord,
} from '../models/keyword-finder-searches.js';

const countryIsoSchema = z
  .string({ required_error: 'country is required', invalid_type_error: 'country must be a string' })
  .trim()
  .regex(/^[A-Za-z]{2}$/, 'country must be a two-letter ISO code such as "us"')
  .transform((s) => s.toLowerCase());

export const discoverRequestSchema = z.object({
  seed: z
    .string({ required_error: 'seed is required', invalid_type_error: 'seed must be a string' })
    .trim()
    .min(1, 'seed must not be empty')
    .max(200, 'seed must be at most 200 characters'),
  country_iso: countryIsoSchema.default('us'),
  /**
   * Optional. Omit for national figures. A town or state code makes the volumes local, with the
   * city -> state -> country ladder behind it.
   */
  location_code: z
    .number({ invalid_type_error: 'location_code must be a number' })
    .int('location_code must be an integer')
    .positive('location_code must be a positive Google location code')
    .optional(),
  language_code: languageCodeSchema,
  /**
   * Optional: search as the plugin does for this service area (towns / statewide / nationwide):
   * volumes summed over the area, the other-place filter, Google's ideas at the business city and
   * the small-town estimate. Overrides location_code.
   */
  service_area: z.lazy(() => serviceAreaSchema).optional(),
  state_hint: z.string().trim().max(40).optional(),
  mode: z.enum(['list', 'recommend'], { invalid_type_error: 'mode must be "list" or "recommend"' }).default('list'),
  /** Opt-in and paid: one SERP call per checked row. Never on by default. */
  serp_check: z.enum(['off', 'top'], { invalid_type_error: 'serp_check must be "off" or "top"' }).default('off'),
  limit: z
    .number({ invalid_type_error: 'limit must be a number' })
    .int('limit must be an integer')
    .min(1, 'limit must be at least 1')
    .max(FINDER_DEFAULTS.maxLimit, `limit must be at most ${FINDER_DEFAULTS.maxLimit}`)
    .optional(),
  /**
   * Change 1 (relevance filter): the business the keywords are for. With a niche or a business type,
   * each keyword is checked ("would a customer of this business search this?") before any paid
   * per-keyword lookup; without one, every keyword is kept as before.
   */
  business: z
    .object({
      niche: z.string().trim().max(120).optional(),
      business_type: z.string().trim().max(120).optional(),
      services: z.string().trim().max(600).optional(),
      description: z.string().trim().max(1000).optional(),
    })
    .optional(),
});

const businessSchema = z
  .object({
    niche: z.string().trim().max(120).optional(),
    business_type: z.string().trim().max(120).optional(),
    services: z.string().trim().max(600).optional(),
    description: z.string().trim().max(1000).optional(),
  })
  .optional();

/**
 * The service area saved in Business details (decided 20 Dec 2026). Towns: one or more, business
 * city first. Statewide: one or more states (the towns list then only says where the business is).
 * Nationwide: national figures, the business city (if any) still where page one is checked from.
 */
export const serviceAreaSchema = z
  .object({
    kind: z.enum(['towns', 'statewide', 'nationwide'], { invalid_type_error: 'service_area.kind must be "towns", "statewide" or "nationwide"' }),
    towns: z.array(z.string().trim().max(120)).max(SERVICE_AREA_LIMITS.maxTowns, `at most ${SERVICE_AREA_LIMITS.maxTowns} towns`).default([]),
    states: z.array(z.string().trim().max(40)).max(SERVICE_AREA_LIMITS.maxStates, `at most ${SERVICE_AREA_LIMITS.maxStates} states`).default([]),
  })
  .transform((a) => ({ ...a, towns: a.towns.filter(Boolean), states: a.states.filter(Boolean) }))
  .refine((a) => a.kind !== 'towns' || a.towns.length > 0, { message: 'a towns service area needs at least one town', path: ['towns'] })
  .refine((a) => a.kind !== 'statewide' || a.states.length > 0, { message: 'a statewide service area needs at least one state', path: ['states'] });

/**
 * The plugin's search: the seed, plus where the business is and what it is (Business details and
 * onboarding). Mode, list size and the first-page check are fixed server-side (D13): a plugin
 * cannot ask for a bigger or more expensive search than the product decided.
 */
export const siteDiscoverRequestSchema = z.object({
  seed: z
    .string({ required_error: 'seed is required', invalid_type_error: 'seed must be a string' })
    .trim()
    .min(1, 'seed must not be empty')
    .max(200, 'seed must be at most 200 characters'),
  /**
   * The service area. When present it decides where the search runs; `town` is then ignored.
   * Absent (a plugin from before 20 Dec 2026): `town` alone, as before.
   */
  service_area: serviceAreaSchema.optional(),
  /** Older plugins: "Palo Alto, CA" from Business details. Empty or absent → nationwide. */
  town: z.string().trim().max(120).optional(),
  state_hint: z.string().trim().max(40).optional(),
  country_iso: countryIsoSchema.default('us'),
  language_code: languageCodeSchema,
  business: businessSchema,
  /**
   * Business details' "Proof" in the business's own words (30 Dec 2026). Plans only: a town it
   * names counts as local proof, so a page for that town may be suggested (keyword-plan.ts).
   */
  proof: z.string().trim().max(1500).optional(),
});

/** D13: one user search = 100 candidates, relevance check, first-page check on the top 10 kept. */
export const SITE_SEARCH = Object.freeze({ mode: 'list' as const, limit: 100, serp_check: 'top' as const });

export const FINDER_DAILY_LIMIT_CODE = 'KEYWORD_FINDER_DAILY_LIMIT_REACHED';
export const FINDER_DAILY_LIMIT_MESSAGE = "You've used today's keyword searches for this site. You can search again tomorrow.";

export const locationsQuerySchema = z.object({
  country: countryIsoSchema.default('us'),
  q: z.string().trim().min(1, 'q must not be empty').max(100, 'q must be at most 100 characters'),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export interface KeywordFinderDeps {
  auth: RequestHandler;
  /** Lazy so the live services are built after dotenv has loaded. */
  finder: () => { discover: (params: DiscoverCall) => Promise<FinderResult> };
  geo: () => GeoService;
  /** False when DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD are absent. */
  configured: () => boolean;
  /** The search log (migration 030). Absent → searches are not recorded and GET /searches answers 503. */
  searches?: () => FinderSearchLog;
  log?: (line: string) => void;
}

export const searchesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  source: z.enum(['admin', 'site']).optional(),
  website_id: z.coerce.number().int().positive().optional(),
  /** The window the cost summary covers. */
  days: z.coerce.number().int().min(1).max(365).default(30),
});

const SEARCH_LOG_UNAVAILABLE = {
  success: false as const,
  error: 'The search log is not available on this server.',
  code: 'SEARCH_LOG_UNAVAILABLE' as const,
};

/** The stable code a failed search is recorded with: the same code the client was sent. */
export function searchErrorCode(err: unknown): string {
  const mapped = keywordDataErrorResponse(err);
  if (mapped) return String((mapped.body as { code?: unknown }).code ?? 'KEYWORD_DATA_ERROR');
  const message = err instanceof Error ? err.message : String(err);
  if (/not a Google Ads location|no country row/.test(message)) return 'VALIDATION_ERROR';
  return 'KEYWORD_FINDER_ERROR';
}

/**
 * Record a search without holding up the answer: the write runs after the response, and a failed
 * write is logged and dropped. A search must never fail because its record could not be kept.
 *
 * The record is passed as a builder and built here, inside the guard: built at the call site, a
 * builder that threw would land in the route's catch after the response had been sent.
 */
export function recordSearch(searches: (() => FinderSearchLog) | undefined, build: () => SearchRecord, log: (l: string) => void): void {
  if (!searches) return;
  let store: FinderSearchLog;
  let rec: SearchRecord;
  try {
    store = searches();
    rec = build();
  } catch (err) {
    log(`[keyword-finder] search not recorded: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  void store.record(rec).catch((err) => {
    log(`[keyword-finder] could not record the search: ${err instanceof Error ? err.message : String(err)}`);
  });
}

export interface DiscoverCall {
  seed: string;
  country_iso: string;
  country_location_code: number;
  location_code?: number;
  /** Several states, figures added up (service area). */
  location_codes?: number[];
  /** Where the first-page check runs from. */
  serp_location_code?: number;
  /** A towns service area's population, for Nathan's estimate (keyword-service-area.ts). */
  area_estimate?: AreaEstimateInput;
  place_filter?: PlaceFilterArea;
  google_ideas?: { location_code: number };
  language_code: string;
  mode: FinderMode;
  limit?: number;
  /** Keyword plans: a list past 100 and every one of Google's ideas (keyword-finder.service.ts). */
  large?: boolean;
  serp_check: 'off' | 'top';
  /** Change 1: the business for the relevance check. */
  business?: { niche?: string; business_type?: string; services?: string; description?: string };
  /** Change 4: the near-me word list (absent → the service's list). */
  near_me_terms?: readonly string[];
  /** Keyword plans only: widen a seed that leads nowhere (keyword-finder.service.ts). The Finders never set it. */
  widen_thin_seed?: boolean;
}

const NOT_CONFIGURED = {
  success: false as const,
  error: 'Keyword data is not configured on this server.',
  code: 'KEYWORD_DATA_NOT_CONFIGURED' as const,
};

/** Moved to keyword-service-area.ts; re-exported for existing callers. */
export { resolveSiteLocation };

/** The request's service area; a request without one (an older plugin) is a single town or nationwide. */
export function serviceAreaFromRequest(body: { service_area?: ServiceAreaInput; town?: string }): ServiceAreaInput {
  if (body.service_area) return body.service_area;
  return body.town ? { kind: 'towns', towns: [body.town], states: [] } : { kind: 'nationwide', towns: [], states: [] };
}

function fail(res: Response, err: unknown, log: (l: string) => void): void {
  const mapped = keywordDataErrorResponse(err);
  if (mapped) {
    if (mapped.retryAfterSeconds) res.set('Retry-After', String(mapped.retryAfterSeconds));
    res.status(mapped.status).json(mapped.body);
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  log(`[keyword-finder] unhandled: ${message}`);
  // A bad location code is the one user-correctable error that reaches here, and it names itself.
  if (/not a Google Ads location|no country row/.test(message)) {
    res.status(400).json({ success: false, error: message, code: 'VALIDATION_ERROR' });
    return;
  }
  res.status(500).json({ success: false, error: 'Keyword finder failed.', code: 'KEYWORD_FINDER_ERROR' });
}

export function createKeywordFinderRouter(deps: KeywordFinderDeps): Router {
  const { auth, finder, geo, configured, searches, log = (l: string) => console.log(l) } = deps;
  const router = Router();

  // The search log: recent searches with their cost, and a cost summary over a window.
  router.get('/searches', auth, async (req, res) => {
    if (!searches) {
      res.status(503).json(SEARCH_LOG_UNAVAILABLE);
      return;
    }
    const parsed = searchesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json(validationErrorBody(parsed.error));
      return;
    }
    const q = parsed.data;
    try {
      const store = searches();
      const [summary, rows] = await Promise.all([
        store.summary(q.days),
        store.recent({ limit: q.limit, source: q.source, website_id: q.website_id }),
      ]);
      res.json({ success: true, summary, searches: rows });
    } catch (err) {
      log(`[keyword-finder] search log read failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ success: false, error: 'Could not read the search log.', code: 'SEARCH_LOG_ERROR' });
    }
  });

  // One search in full, with what it recommended.
  router.get('/searches/:id', auth, async (req, res) => {
    if (!searches) {
      res.status(503).json(SEARCH_LOG_UNAVAILABLE);
      return;
    }
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ success: false, error: 'id must be a positive integer', code: 'VALIDATION_ERROR' });
      return;
    }
    try {
      const row = await searches().get(id);
      if (!row) {
        res.status(404).json({ success: false, error: 'No such search.', code: 'NOT_FOUND' });
        return;
      }
      res.json({ success: true, search: row });
    } catch (err) {
      log(`[keyword-finder] search log read failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).json({ success: false, error: 'Could not read the search log.', code: 'SEARCH_LOG_ERROR' });
    }
  });

  router.get('/locations', auth, async (req, res) => {
    if (!configured()) {
      res.status(503).json(NOT_CONFIGURED);
      return;
    }
    const parsed = locationsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json(validationErrorBody(parsed.error));
      return;
    }
    try {
      const found: GeoStep[] = await geo().searchLocations(parsed.data.country, parsed.data.q, parsed.data.limit);
      res.json({ success: true, locations: found });
    } catch (err) {
      fail(res, err, log);
    }
  });

  router.post('/discover', auth, async (req, res) => {
    if (!configured()) {
      res.status(503).json(NOT_CONFIGURED);
      return;
    }
    const parsed = discoverRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(validationErrorBody(parsed.error));
      return;
    }
    const body = parsed.data;
    const started = Date.now();
    const meta = (): SearchMeta => ({
      source: 'admin',
      website_id: null,
      user_id: null,
      seed: body.seed,
      country_iso: body.country_iso,
      requested_town: body.service_area ? describeServiceArea(body.service_area) : null,
      requested_location_code: body.location_code ?? null,
      mode: body.mode,
      list_limit: body.limit ?? null,
      serp_check: body.serp_check,
      business: body.business ?? null,
      duration_ms: Date.now() - started,
    });
    try {
      // Labs takes a country code, so it is resolved here rather than trusted from the request:
      // a caller that could choose it could point a "national" figure at the wrong nation.
      const countryCode = await geo().countryLocationCode(body.country_iso);
      // A service area: resolved exactly as the plugin's search resolves it.
      const area = body.service_area;
      const resolved = area ? await resolveServiceArea(geo(), body.country_iso, area, body.state_hint) : null;
      const codes = resolved?.volume_location_codes ?? [];
      const result = await finder().discover({
        seed: body.seed,
        country_iso: body.country_iso,
        country_location_code: countryCode,
        location_code: resolved ? (codes.length === 1 ? codes[0] : undefined) : body.location_code,
        ...(resolved && area
          ? {
              location_codes: codes.length > 1 ? codes : undefined,
              serp_location_code: resolved.serp_location_code ?? undefined,
              area_estimate: areaEstimateFor(body.country_iso, resolved, body.state_hint) ?? undefined,
              place_filter: placeFilterFor(body.country_iso, area, body.state_hint) ?? undefined,
              google_ideas: { location_code: resolved.serp_location_code ?? codes[0] ?? countryCode },
            }
          : {}),
        language_code: body.language_code,
        mode: body.mode,
        limit: body.limit,
        serp_check: body.serp_check,
        business: body.business,
      });
      // D14 / change 2: the admin's "Preview as user" renders exactly what the plugin route sends.
      res.json({ success: true, ...result, user_view: toUserView(result) });
      recordSearch(searches, () => searchRecordFromResult(meta(), result), log);
    } catch (err) {
      fail(res, err, log);
      recordSearch(searches, () => searchRecordFromError(meta(), searchErrorCode(err)), log);
    }
  });

  return router;
}

export interface KeywordFinderSiteDeps {
  /** Plugin auth (validateApiAccess): sets req.user and req.website. */
  auth: RequestHandler;
  rateLimit?: RequestHandler;
  finder: KeywordFinderDeps['finder'];
  geo: () => GeoService;
  configured: () => boolean;
  /** D13: the per-site daily counter (models/keyword-finder-usage.ts). */
  usage: () => FinderUsageStore;
  dailyLimit: () => number;
  nearMeTerms?: () => readonly string[];
  /** The search log (migration 030). Absent → searches are not recorded. */
  searches?: () => FinderSearchLog;
  log?: (line: string) => void;
}

/** Plugin-facing Keyword Finder (changes 2 to 5). Sends the user view only. */
export function createKeywordFinderSiteRouter(deps: KeywordFinderSiteDeps): Router {
  const { auth, rateLimit, finder, geo, configured, usage, dailyLimit, searches, nearMeTerms = () => NEAR_ME_TERMS_DEFAULT, log = (l: string) => console.log(l) } = deps;
  const router = Router();
  const guards: RequestHandler[] = rateLimit ? [auth, rateLimit] : [auth];

  router.post('/discover', ...guards, async (req, res) => {
    if (!configured()) {
      res.status(503).json(NOT_CONFIGURED);
      return;
    }
    const parsed = siteDiscoverRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(validationErrorBody(parsed.error));
      return;
    }
    const body = parsed.data;
    const r = req as typeof req & { website?: { id?: number }; user?: { id?: number } };
    const websiteId = Number(r.website?.id ?? 0);
    if (!(websiteId > 0)) {
      res.status(401).json({ success: false, error: 'This site is not connected.', code: 'NOT_CONNECTED' });
      return;
    }

    const limit = dailyLimit();
    let reservation: { used: number; usageDate: string } | null;
    try {
      reservation = await usage().reserve(websiteId, limit);
    } catch (err) {
      log(`[keyword-finder-site] daily cap check failed, refusing the search: ${err instanceof Error ? err.message : String(err)}`);
      res.status(503).json({ success: false, error: 'Keyword search is unavailable right now. Please try again shortly.', code: 'KEYWORD_FINDER_UNAVAILABLE' });
      return;
    }
    if (!reservation) {
      res.status(429).json({ success: false, error: FINDER_DAILY_LIMIT_MESSAGE, code: FINDER_DAILY_LIMIT_CODE, limit });
      return;
    }

    let delivered = false;
    const started = Date.now();
    const area = serviceAreaFromRequest(body);
    let resolved: ResolvedServiceArea | null = null;
    const meta = (): SearchMeta => ({
      source: 'site',
      website_id: websiteId,
      user_id: Number(r.user?.id ?? 0) > 0 ? Number(r.user?.id) : null,
      seed: body.seed,
      country_iso: body.country_iso,
      requested_town: area.kind === 'towns' && !body.service_area ? (body.town ?? null) : describeServiceArea(area),
      requested_location_code: resolved?.volume_location_codes[0] ?? null,
      mode: SITE_SEARCH.mode,
      list_limit: SITE_SEARCH.limit,
      serp_check: SITE_SEARCH.serp_check,
      business: body.business ?? null,
      duration_ms: Date.now() - started,
    });
    try {
      const country = await geo().countryLocationCode(body.country_iso);
      resolved = await resolveServiceArea(geo(), body.country_iso, area, body.state_hint);
      const codes = resolved.volume_location_codes;
      const terms = nearMeTerms();
      const result = await finder().discover({
        seed: body.seed,
        country_iso: body.country_iso,
        country_location_code: country,
        location_code: codes.length === 1 ? codes[0] : undefined,
        location_codes: codes.length > 1 ? codes : undefined,
        serp_location_code: resolved.serp_location_code ?? undefined,
        area_estimate: areaEstimateFor(body.country_iso, resolved, body.state_hint) ?? undefined,
        place_filter: placeFilterFor(body.country_iso, area, body.state_hint) ?? undefined,
        // Step 4: Google's ideas, asked where page one is checked from (the business city), else the country.
        google_ideas: { location_code: resolved.serp_location_code ?? codes[0] ?? country },
        language_code: body.language_code,
        mode: SITE_SEARCH.mode,
        limit: SITE_SEARCH.limit,
        serp_check: SITE_SEARCH.serp_check,
        business: body.business,
        near_me_terms: terms,
      });
      const view = toUserView(result, terms);
      delivered = view.items.length > 0 || view.tip !== null;
      log(
        `[keyword-finder-site] website=${websiteId} seed="${body.seed}" area="${describeServiceArea(area)}" ` +
          `resolved=${result.level_used ? result.level_used.location_name : 'national'} not_found=${resolved.not_found.length} ideas=${view.items.length} near_me=${view.tip?.keywords.length ?? 0} ` +
          `dropped=${result.excluded.length} cost_usd=${result.cost_usd.toFixed(4)} ai_cost_usd=${result.relevance.cost_usd ?? 'n/a'} used=${reservation.used}/${limit}`,
      );
      res.json({
        success: true,
        ...view,
        // What the ideas are for: the service area as saved, not the rung the figures came from.
        place: resolved.label ?? view.place,
        town_found: resolved.main_town_found,
        not_found: resolved.not_found,
        searches_left_today: Math.max(0, limit - (delivered ? reservation.used : reservation.used - 1)),
      });
      recordSearch(searches, () => searchRecordFromResult(meta(), result), log);
    } catch (err) {
      fail(res, err, log);
      recordSearch(searches, () => searchRecordFromError(meta(), searchErrorCode(err)), log);
    } finally {
      if (!delivered) {
        try {
          await usage().release(websiteId, reservation.usageDate);
        } catch (err) {
          log(`[keyword-finder-site] could not hand back an unused search: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  });

  return router;
}
