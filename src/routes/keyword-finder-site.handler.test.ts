/**
 * The plugin-facing Keyword Finder route (changes 2 to 5), over HTTP with fake services.
 *
 * What is being protected:
 *  1. Plugin auth on the route; the admin routes stay admin-only (a plugin key does not open them).
 *  2. The response is the user view only: no volume, difficulty, intent, score, cost or admin text,
 *     even though the service result underneath has all of them.
 *  3. Search size and the first-page check are fixed by the server, not the plugin (D13).
 *  4. The per-site daily cap: the 6th search of the day is refused; failed or empty searches give
 *     their slot back.
 *  5. "Palo Alto, CA" resolves to the city; an unknown town runs nationwide and says so.
 *  7. The service area (20 Dec 2026): a list of towns, one or more states, or nationwide, with the
 *     business city as where page one is checked from; older plugins' single town still works.
 *  6. Every search the site runs is written to the search log (030) with the site, the town as
 *     typed and where it resolved; a search the cap refused is not (it ran nothing).
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Router, type RequestHandler } from 'express';
import { startTestApp, type TestApp } from '../test/helpers/http-app.js';
import { createKeywordFinderRouter, createKeywordFinderSiteRouter, FINDER_DAILY_LIMIT_CODE, type DiscoverCall } from './keyword-finder.handler.js';
import { DataForSeoError } from '../services/keyword-data/dataforseo.client.js';
import type { GeoService, GeoStep } from '../services/keyword-data/keyword-geo.service.js';
import type { FinderItem, FinderResult } from '../services/keyword-data/keyword-finder.service.js';
import { SCORING_DEFAULTS } from '../services/keyword-data/keyword-scoring.js';
import { createMemoryFinderUsage } from '../models/keyword-finder-usage.js';
import { createMemorySearchLog, type FinderSearchLog } from '../models/keyword-finder-searches.js';
import { findPlace, statePopulation } from '../services/geo-data/us-places.js';

const PALO_ALTO: GeoStep = { location_code: 1014109, location_name: 'Palo Alto,California,United States', location_type: 'City', parent_code: 21137, depth: 0 };
const PALO_ALTO_TX: GeoStep = { location_code: 9999999, location_name: 'Palo Alto,Texas,United States', location_type: 'City', parent_code: 21176, depth: 0 };

/** Plugin auth stub: x-api-key "site-key" → website 7. */
const pluginAuth: RequestHandler = (req, res, next) => {
  if (req.header('x-api-key') !== 'site-key') return res.status(401).json({ success: false, error: 'Invalid API key' });
  (req as any).user = { id: 3 };
  (req as any).website = { id: 7 };
  next();
};
const admin: RequestHandler = (req, res, next) => (req.header('authorization') === 'Bearer admin' ? next() : res.status(401).json({ success: false }));

function item(over: Partial<FinderItem>): FinderItem {
  return {
    keyword: 'k', is_seed: false, national_volume: 6600, local_volume: 10, volume_used: 10, volume_scope: 'local',
    keyword_difficulty: 25, difficulty_reported: 25, intent: 'informational', opportunity_score: 12, light: 'yellow',
    light_label: 'Worth it', serp: null, reason: 'About 10 searches a month in Palo Alto.', long_tail: false,
    relevance: { customer_search: true, reason: 'patient need', source: 'model' }, ...over,
  };
}

function fullResult(): FinderResult {
  return {
    seed: 'dentist', mode: 'list',
    items: [
      item({ keyword: 'dentist', is_seed: true, volume_used: 480, local_volume: 480, national_volume: 1000000, keyword_difficulty: 45, opportunity_score: 23 }),
      item({ keyword: 'find a dentist by insurance', light: 'red', intent: 'navigational', light_label: 'Tough fight' }),
      item({ keyword: 'what type of dentist do i need', long_tail: true, volume_used: null, local_volume: 0, opportunity_score: null, keyword_difficulty: 5 }),
    ],
    level_used: PALO_ALTO, country_location_code: 2840, notice: 'Palo Alto had enough data.', geo_ladder: [{ cost: 0.09 }],
    keywords_without_data: 1, serp_checked: 2, cost_usd: 0.1626, rules: SCORING_DEFAULTS as FinderResult['rules'],
    cost_breakdown: { labs_related: 0.0238, labs_overview: 0.0101, ads_volume: 0.09, serp_check: 0.0387 },
    relevance: { ran: true, prompt_version: 'p', kept: 4, dropped: 76, unchecked: 0, cached: 0, cost_usd: 0.0686 },
    excluded: [{ keyword: 'dentist salary', national_volume: 27100, keyword_difficulty: null, difficulty_reported: 0, intent: 'informational', relevance: { customer_search: false, reason: 'career', source: 'model' }, dropped_by: 'relevance' }],
    cleaned: { other_place: 0, firm_name: 0, variants_merged: 0 },
    near_me: [item({ keyword: 'dentist near me', volume_used: 720 })],
  };
}

let app: TestApp | null = null;
afterEach(async () => {
  const a = app;
  app = null;
  await a?.close();
});

function build(opts: { discover?: (p: DiscoverCall) => Promise<FinderResult>; search?: (q: string) => GeoStep[]; limit?: number; searches?: FinderSearchLog } = {}) {
  const calls: DiscoverCall[] = [];
  const geo = {
    async searchLocations(_c: string, q: string) { return opts.search ? opts.search(q) : [PALO_ALTO, PALO_ALTO_TX]; },
    async countryLocationCode() { return 2840; },
    async resolveLadder() { return [PALO_ALTO]; },
    async localVolumes() { throw new Error('not used'); },
  } as unknown as GeoService;
  const finder = () => ({ discover: async (p: DiscoverCall) => { calls.push(p); return opts.discover ? opts.discover(p) : fullResult(); } });
  const usage = createMemoryFinderUsage();
  const searches = opts.searches ? () => opts.searches! : undefined;
  const site = createKeywordFinderSiteRouter({ auth: pluginAuth, finder, geo: () => geo, configured: () => true, usage: () => usage, dailyLimit: () => opts.limit ?? 5, searches, log: () => {} });
  const adminRouter = createKeywordFinderRouter({ auth: admin, finder, geo: () => geo, configured: () => true, log: () => {} });
  const router = Router();
  router.use('/site', site);
  router.use('/', adminRouter);
  return { router, calls };
}

const KEY = { 'x-api-key': 'site-key' };
const BODY = { seed: 'dentist', town: 'Palo Alto, CA', business: { niche: 'Dental / Orthodontics', business_type: 'Dentist', services: 'Cleanings', description: 'Family practice.' } };

describe('auth', () => {
  test('the site route needs the plugin credentials; the admin routes are not opened by them', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    assert.equal((await app.post('/api/v1/keyword-finder/site/discover', BODY)).status, 401);
    assert.equal((await app.post('/api/v1/keyword-finder/discover', { seed: 'dentist' }, KEY)).status, 401, 'full table: admin only');
    assert.equal((await app.get('/api/v1/keyword-finder/locations?q=palo', KEY)).status, 401);
    assert.equal(calls.length, 0, 'nothing spent without auth');
  });
});

describe('POST /site/discover', () => {
  test('answers with the user view only: no volume, difficulty, intent, score, cost, notice or admin reason', async () => {
    const { router } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY);
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body).sort(), ['items', 'not_found', 'place', 'searches_left_today', 'seed', 'success', 'tip', 'town_found']);
    for (const i of r.body.items) assert.deepEqual(Object.keys(i).sort(), ['can_write', 'keyword', 'long_tail', 'reason', 'verdict']);
    const json = JSON.stringify(r.body);
    assert.doesNotMatch(json, /volume|difficulty|intent|score|cost|national|serp|relevance|light|notice|ladder|excluded|salary|\$|searches a month|Worth it|Tough fight/i);
    assert.deepEqual(r.body.items.map((i: any) => `${i.keyword}|${i.verdict}|${i.long_tail}|${i.can_write}`), [
      'dentist|Possible|false|true',
      'what type of dentist do i need|Possible|true|true',
      'find a dentist by insurance|Skip|false|false',
    ]);
    assert.deepEqual(r.body.tip, { example: 'dentist near me', keywords: ['dentist near me'] });
    assert.equal(r.body.place, 'Palo Alto, California');
    assert.equal(r.body.searches_left_today, 4);
  });

  test('the server fixes the search: 100 keywords, list mode, first-page check on; business and near-me list passed', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    await app.post('/api/v1/keyword-finder/site/discover', { ...BODY, limit: 5, serp_check: 'off', mode: 'recommend' }, KEY);
    assert.equal(calls[0].limit, 100);
    assert.equal(calls[0].mode, 'list');
    assert.equal(calls[0].serp_check, 'top');
    assert.equal(calls[0].country_location_code, 2840);
    assert.deepEqual(calls[0].business, BODY.business);
    assert.ok(calls[0].near_me_terms && calls[0].near_me_terms.includes('near me'));
  });

  test('"Palo Alto, CA" resolves to the California city; an unknown or ambiguous town runs nationwide and says so', async () => {
    const a = build();
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    const r1 = await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY);
    assert.equal(a.calls[0].location_code, PALO_ALTO.location_code);
    assert.equal(r1.body.town_found, true);
    const r2 = await app.post('/api/v1/keyword-finder/site/discover', { ...BODY, town: 'Palo Alto' }, KEY);
    assert.equal(a.calls[1].location_code, undefined, 'two Palo Altos and no state: nationwide');
    assert.equal(r2.body.town_found, false);
    const r3 = await app.post('/api/v1/keyword-finder/site/discover', { ...BODY, town: '' }, KEY);
    assert.equal(a.calls[2].location_code, undefined);
    assert.equal(r3.body.town_found, null, 'no town asked for (nationwide business)');
    await app.post('/api/v1/keyword-finder/site/discover', { ...BODY, town: 'Palo Alto', state_hint: 'TX' }, KEY);
    assert.equal(a.calls[3].location_code, PALO_ALTO_TX.location_code, 'the state hint settles it');
  });

  test('D13: five searches a day per site; the sixth is refused before anything is spent', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    for (let n = 1; n <= 5; n += 1) {
      const r = await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY);
      assert.equal(r.status, 200);
      assert.equal(r.body.searches_left_today, 5 - n);
    }
    const r6 = await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY);
    assert.equal(r6.status, 429);
    assert.equal(r6.body.code, FINDER_DAILY_LIMIT_CODE);
    assert.equal(r6.body.limit, 5);
    assert.equal(calls.length, 5, 'the refused search cost nothing');
  });

  test('a failed or empty search gives its slot back', async () => {
    let mode: 'fail' | 'empty' | 'ok' = 'fail';
    const { router } = build({
      limit: 1,
      discover: async () => {
        if (mode === 'fail') throw new DataForSeoError({ kind: 'server', level: 'http', endpoint: 'related_keywords', message: 'HTTP 503' });
        if (mode === 'empty') return { ...fullResult(), items: [], near_me: [] };
        return fullResult();
      },
    });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r1 = await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY);
    assert.notEqual(r1.status, 200);
    mode = 'empty';
    const r2 = await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY);
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.body.items, []);
    assert.equal(r2.body.searches_left_today, 1, 'nothing found: not counted');
    mode = 'ok';
    const r3 = await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY);
    assert.equal(r3.status, 200, 'the slot was still there');
    assert.equal(r3.body.searches_left_today, 0);
  });

  test('bad input is refused before the cap is touched', async () => {
    const { router, calls } = build({ limit: 1 });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    assert.equal((await app.post('/api/v1/keyword-finder/site/discover', { seed: '' }, KEY)).status, 400);
    assert.equal((await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY)).status, 200, 'the 400 did not use the only slot');
    assert.equal(calls.length, 1);
  });
});

describe('admin route: user_view for "Preview as user"', () => {
  test('the admin response carries the full table AND the exact user view', async () => {
    const { router } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.post('/api/v1/keyword-finder/discover', { seed: 'dentist' }, { Authorization: 'Bearer admin' });
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].volume_used, 480, 'admin keeps the figures');
    assert.equal(r.body.cost_usd, 0.1626);
    assert.deepEqual(r.body.user_view.items.map((i: any) => i.verdict), ['Possible', 'Possible', 'Skip']);
    assert.deepEqual(r.body.user_view.tip.keywords, ['dentist near me']);
  });
});

describe('search log', () => {
  const settle = () => new Promise((r) => setImmediate(r));

  test('a site search is recorded with the site, the town as typed, where it resolved and what it recommended', async () => {
    const searches = createMemorySearchLog();
    const { router } = build({ searches });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY);
    await settle();

    const [row] = await searches.recent({ limit: 10 });
    assert.equal(row.source, 'site');
    assert.equal(row.status, 'ok');
    assert.equal(row.website_id, 7);
    assert.equal(row.user_id, 3);
    assert.equal(row.requested_town, 'Palo Alto, CA');
    assert.equal(row.requested_location_code, PALO_ALTO.location_code);
    assert.equal(row.level_used_code, PALO_ALTO.location_code);
    assert.deepEqual([row.mode, row.list_limit, row.serp_check], ['list', 100, 'top'], 'what the server fixed, not what the plugin sent');
    assert.equal(row.business?.business_type, 'Dentist');
    assert.equal(row.dataforseo_cost_usd, 0.1626);
    assert.equal(row.ai_cost_usd, 0.0686);

    const full = await searches.get(row.id);
    assert.deepEqual(full?.results?.items.map((i) => `${i.k}|${i.light}`), ['dentist|yellow', 'find a dentist by insurance|red', 'what type of dentist do i need|yellow']);
    assert.deepEqual(full?.results?.near_me, ['dentist near me']);
    assert.equal(full?.results?.excluded[0].k, 'dentist salary');
  });

  test('a failed site search is recorded with its code and the town it was aimed at', async () => {
    const searches = createMemorySearchLog();
    const { router } = build({
      searches,
      discover: async () => {
        throw new DataForSeoError({ kind: 'server', level: 'http', endpoint: 'related_keywords', message: 'HTTP 503' });
      },
    });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY);
    await settle();

    const [row] = await searches.recent({ limit: 10 });
    assert.equal(row.status, 'error');
    assert.equal(row.error_code, r.body.code);
    assert.equal(row.requested_location_code, PALO_ALTO.location_code, 'resolved before the failure, so still known');
    assert.equal(row.dataforseo_cost_usd, null);
  });

  test('a search the daily cap refused ran nothing and is not recorded', async () => {
    const searches = createMemorySearchLog();
    const { router } = build({ searches, limit: 1 });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY);
    assert.equal((await app.post('/api/v1/keyword-finder/site/discover', BODY, KEY)).status, 429);
    await settle();
    assert.equal((await searches.recent({ limit: 10 })).length, 1);
  });
});

describe('service area (decided 20 Dec 2026)', () => {
  const TAMPA: GeoStep = { location_code: 1015214, location_name: 'Tampa,Florida,United States', location_type: 'City', parent_code: 21142, depth: 0 };
  const BRANDON: GeoStep = { location_code: 1015100, location_name: 'Brandon,Florida,United States', location_type: 'City', parent_code: 21142, depth: 0 };
  const CLEARWATER: GeoStep = { location_code: 1015120, location_name: 'Clearwater,Florida,United States', location_type: 'City', parent_code: 21142, depth: 0 };
  const FLORIDA: GeoStep = { location_code: 21142, location_name: 'Florida,United States', location_type: 'State', parent_code: 2840, depth: 0 };
  const GEORGIA: GeoStep = { location_code: 21144, location_name: 'Georgia,United States', location_type: 'State', parent_code: 2840, depth: 0 };
  const PLACES = [TAMPA, BRANDON, CLEARWATER, FLORIDA, GEORGIA];
  const search = (q: string) => PLACES.filter((l) => l.location_name.toLowerCase().includes(q.toLowerCase()));
  const post = (a: TestApp, area: unknown, extra: Record<string, unknown> = {}) =>
    a.post('/api/v1/keyword-finder/site/discover', { seed: 'roof repair', service_area: area, ...extra }, KEY);

  test('towns: figures from the business city, the other towns in the label, unknown ones named', async () => {
    const a = build({ search });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    const r = await post(app, { kind: 'towns', towns: ['Tampa, FL', 'Brandon, FL', 'Clearwater, FL', 'Atlantis, FL'] });
    assert.equal(r.status, 200);
    assert.equal(a.calls[0].location_code, TAMPA.location_code);
    assert.equal(a.calls[0].location_codes, undefined);
    assert.equal(a.calls[0].serp_location_code, TAMPA.location_code);
    assert.equal(r.body.place, 'Tampa, Florida and 2 more towns');
    assert.deepEqual(r.body.not_found, ['Atlantis, FL']);
    assert.equal(r.body.town_found, true);
  });

  test('one saved town is the whole service area', async () => {
    const a = build({ search });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    const r = await post(app, { kind: 'towns', towns: ['Tampa, FL'] });
    assert.equal(a.calls[0].location_code, TAMPA.location_code);
    assert.equal(r.body.place, 'Tampa, Florida');
    assert.deepEqual(r.body.not_found, []);
  });

  test('towns: the business city unknown → the next known town leads, and the user is told which was missed', async () => {
    const a = build({ search });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    const r = await post(app, { kind: 'towns', towns: ['Atlantis, FL', 'Brandon, FL'] });
    assert.equal(a.calls[0].location_code, BRANDON.location_code);
    assert.equal(r.body.town_found, false);
    assert.deepEqual(r.body.not_found, ['Atlantis, FL']);
    assert.equal(r.body.place, 'Brandon, Florida');
  });

  test('statewide over two states: one code each (summed), page one from the business city', async () => {
    const a = build({ search });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    const r = await post(app, { kind: 'statewide', states: ['FL', 'Georgia'], towns: ['Tampa, FL'] });
    assert.equal(a.calls[0].location_code, undefined);
    assert.deepEqual(a.calls[0].location_codes, [FLORIDA.location_code, GEORGIA.location_code]);
    assert.equal(a.calls[0].serp_location_code, TAMPA.location_code);
    assert.equal(r.body.place, 'Florida and Georgia');
    assert.equal(r.body.town_found, null);
  });

  test('statewide over one state, no business city: the state for both', async () => {
    const a = build({ search });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    const r = await post(app, { kind: 'statewide', states: ['Florida'] });
    assert.equal(a.calls[0].location_code, FLORIDA.location_code);
    assert.equal(a.calls[0].serp_location_code, FLORIDA.location_code);
    assert.equal(r.body.place, 'Florida');
  });

  test('nationwide: national figures, page one still from the business city', async () => {
    const a = build({ search });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    const r = await post(app, { kind: 'nationwide', towns: ['Tampa, FL'] });
    assert.equal(a.calls[0].location_code, undefined);
    assert.equal(a.calls[0].location_codes, undefined);
    assert.equal(a.calls[0].serp_location_code, TAMPA.location_code);
    assert.equal(r.body.town_found, null);
    assert.deepEqual(r.body.not_found, []);
  });

  test('the service area wins over an old-style town sent alongside it', async () => {
    const a = build({ search });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    await post(app, { kind: 'nationwide', towns: [] }, { town: 'Tampa, FL' });
    assert.equal(a.calls[0].location_code, undefined);
  });

  test('refused before anything is spent: empty towns, empty states, too many towns, unknown kind', async () => {
    const a = build({ search });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    assert.equal((await post(app, { kind: 'towns', towns: ['  '] })).status, 400);
    assert.equal((await post(app, { kind: 'statewide', states: [] })).status, 400);
    assert.equal((await post(app, { kind: 'towns', towns: Array.from({ length: 26 }, (_, i) => `Town ${i}`) })).status, 400);
    assert.equal((await post(app, { kind: 'county', towns: ['Tampa, FL'] })).status, 400);
    assert.equal(a.calls.length, 0);
  });

  test("towns in the US: the area's Census population goes with the search, for Nathan's estimate", async () => {
    const a = build({ search });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    await post(app, { kind: 'towns', towns: ['Tampa, FL', 'Brandon, FL', 'Atlantis, FL'] });
    const tampa = findPlace('Tampa, FL')!.population;
    const brandon = findPlace('Brandon, FL')!.population;
    assert.deepEqual(a.calls[0].area_estimate, {
      area_population: tampa + brandon,
      other_towns_population: brandon,
      state_population: statePopulation('FL'),
      country_population: a.calls[0].area_estimate!.country_population,
    }, 'a town Google does not know is not counted: the search does not cover it');
    assert.ok(a.calls[0].area_estimate!.country_population > 300_000_000);
    await post(app, { kind: 'statewide', states: ['FL'] });
    await post(app, { kind: 'nationwide', towns: ['Tampa, FL'] });
    assert.equal(a.calls[1].area_estimate, undefined, 'statewide: the state figure is the demand already');
    assert.equal(a.calls[2].area_estimate, undefined);
  });

  test('the saved area, as saved, goes with the search for the "another place" filter (US only)', async () => {
    const a = build({ search });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    await post(app, { kind: 'towns', towns: ['Tampa, FL', 'Atlantis, FL'] }, { state_hint: 'FL' });
    await post(app, { kind: 'statewide', states: ['Florida', 'GA'] });
    await post(app, { kind: 'nationwide', towns: ['Tampa, FL'] });
    assert.deepEqual(a.calls[0].place_filter, { kind: 'towns', towns: ['Tampa, FL', 'Atlantis, FL'], states: ['FL'], state_hint: 'FL' }, 'a town Google does not know is still never dropped');
    assert.deepEqual(a.calls[1].place_filter?.states, ['FL', 'GA']);
    assert.equal(a.calls[2].place_filter?.kind, 'nationwide');
    await post(app, { kind: 'towns', towns: ['Toronto, ON'] }, { country_iso: 'ca' });
    assert.equal(a.calls.length, 4);
    assert.equal(a.calls[3].place_filter, undefined, 'outside the US there is no town list to check against');
  });

  test("Google's ideas are asked where page one is checked from: the business city, the first state, else the country", async () => {
    const a = build({ search });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    await post(app, { kind: 'towns', towns: ['Tampa, FL'] });
    await post(app, { kind: 'statewide', states: ['FL', 'GA'] });
    await post(app, { kind: 'nationwide' });
    assert.deepEqual(a.calls.map((c) => c.google_ideas?.location_code), [TAMPA.location_code, FLORIDA.location_code, 2840]);
  });

  test('the search log names the service area', async () => {
    const searches = createMemorySearchLog();
    const a = build({ search, searches });
    app = await startTestApp([['/api/v1/keyword-finder', a.router]]);
    await post(app, { kind: 'statewide', states: ['FL', 'GA'], towns: ['Tampa, FL'] });
    await new Promise((r) => setImmediate(r));
    const [row] = await searches.recent({ limit: 1 });
    assert.equal(row.requested_town, 'statewide: FL; GA');
    assert.equal(row.requested_location_code, FLORIDA.location_code);
  });
});
