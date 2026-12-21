/**
 * The Keyword Finder admin API over HTTP, with fake services. No network, no credentials.
 *
 * What is being protected:
 *  1. Admin only, on both endpoints, before anything is spent.
 *  2. A server without DataForSEO credentials says so plainly instead of failing obscurely.
 *  3. The country code is resolved server-side, never taken from the request.
 *  4. Provider failures map to the same stable codes the metrics route already uses.
 *  5. Every search, ok or failed, is written to the search log (030), and a log that fails never
 *     fails the search. The log's read endpoints are admin only.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { RequestHandler } from 'express';
import { startTestApp, type TestApp } from '../test/helpers/http-app.js';
import { createKeywordFinderRouter, recordSearch, type DiscoverCall } from './keyword-finder.handler.js';
import { DataForSeoError } from '../services/keyword-data/dataforseo.client.js';
import type { GeoService, GeoStep } from '../services/keyword-data/keyword-geo.service.js';
import type { FinderResult } from '../services/keyword-data/keyword-finder.service.js';
import { createMemorySearchLog, type FinderSearchLog } from '../models/keyword-finder-searches.js';

const admin: RequestHandler = (req, res, next) =>
  req.header('authorization') === 'Bearer admin' ? next() : res.status(401).json({ success: false });

const AUSTIN: GeoStep = {
  location_code: 1026201,
  location_name: 'Austin,Texas,United States',
  location_type: 'City',
  parent_code: 21176,
  depth: 0,
};

let app: TestApp | null = null;
afterEach(async () => {
  const a = app;
  app = null;
  await a?.close();
});

function emptyResult(over: Partial<FinderResult> = {}): FinderResult {
  return {
    seed: 'leather wallets',
    mode: 'list',
    items: [],
    level_used: null,
    country_location_code: 2840,
    notice: null,
    geo_ladder: [],
    keywords_without_data: 0,
    serp_checked: 0,
    cost_usd: 0.03,
    cost_breakdown: { labs_related: 0.02, labs_overview: 0.01, ads_volume: 0, serp_check: 0 },
    rules: {} as FinderResult['rules'],
    relevance: { ran: false, prompt_version: null, kept: 0, dropped: 0, unchecked: 0, cached: 0, cost_usd: 0 },
    excluded: [],
    cleaned: { other_place: 0, firm_name: 0, variants_merged: 0 },
    near_me: [],
    ...over,
  };
}

function build(
  opts: {
    configured?: boolean;
    discover?: (p: DiscoverCall) => Promise<FinderResult>;
    countryCode?: () => Promise<number>;
    search?: () => Promise<GeoStep[]>;
    searches?: FinderSearchLog;
    log?: (line: string) => void;
  } = {},
) {
  const calls: DiscoverCall[] = [];
  const geo = {
    async searchLocations() {
      return opts.search ? opts.search() : [AUSTIN];
    },
    async countryLocationCode() {
      return opts.countryCode ? opts.countryCode() : 2840;
    },
    async resolveLadder() {
      return [AUSTIN];
    },
    async localVolumes() {
      throw new Error('not used');
    },
  } as unknown as GeoService;

  const router = createKeywordFinderRouter({
    auth: admin,
    configured: () => opts.configured ?? true,
    geo: () => geo,
    finder: () => ({
      discover: async (p: DiscoverCall) => {
        calls.push(p);
        return opts.discover ? opts.discover(p) : emptyResult();
      },
    }),
    searches: opts.searches ? () => opts.searches! : undefined,
    log: opts.log ?? (() => {}),
  });
  return { router, calls };
}

describe('auth and configuration', () => {
  test('both endpoints are admin only', async () => {
    const { router } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    assert.equal((await app.post('/api/v1/keyword-finder/discover', { seed: 'x' })).status, 401);
    assert.equal((await app.get('/api/v1/keyword-finder/locations?q=austin')).status, 401);
  });

  test('a server without credentials says so rather than failing obscurely', async () => {
    const { router, calls } = build({ configured: false });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);

    const r = await app.post('/api/v1/keyword-finder/discover', { seed: 'x' }, { Authorization: 'Bearer admin' });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'KEYWORD_DATA_NOT_CONFIGURED');
    assert.equal(calls.length, 0, 'nothing is attempted without credentials');
  });
});

describe('POST /discover', () => {
  test('resolves the country code server-side and passes the request through', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);

    const r = await app.post(
      '/api/v1/keyword-finder/discover',
      { seed: '  Leather Wallets ', country_iso: 'US', location_code: 1026201, mode: 'recommend' },
      { Authorization: 'Bearer admin' },
    );

    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    assert.equal(calls[0].country_location_code, 2840, 'resolved, not taken from the body');
    assert.equal(calls[0].country_iso, 'us');
    assert.equal(calls[0].seed, 'Leather Wallets', 'trimmed');
    assert.equal(calls[0].location_code, 1026201);
    assert.equal(calls[0].mode, 'recommend');
    assert.equal(calls[0].language_code, 'en');
  });

  test('a service area searches as the plugin does: area volumes, the place filter and Google ideas; it wins over location_code', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.post(
      '/api/v1/keyword-finder/discover',
      { seed: 'roof repair', location_code: 1026201, service_area: { kind: 'towns', towns: ['Austin, TX'] }, state_hint: 'TX' },
      { Authorization: 'Bearer admin' },
    );
    assert.equal(r.status, 200);
    assert.equal(calls[0].location_code, AUSTIN.location_code, 'the area, not the location_code');
    assert.equal(calls[0].place_filter?.kind, 'towns');
    assert.equal(calls[0].google_ideas?.location_code, AUSTIN.location_code);
  });

  test('without a service area nothing changes: no place filter, no Google ideas', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    await app.post('/api/v1/keyword-finder/discover', { seed: 'x', location_code: 1026201 }, { Authorization: 'Bearer admin' });
    assert.equal(calls[0].place_filter, undefined);
    assert.equal(calls[0].google_ideas, undefined);
  });

  test('defaults to a national list when no location is given', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    await app.post('/api/v1/keyword-finder/discover', { seed: 'x' }, { Authorization: 'Bearer admin' });
    assert.equal(calls[0].location_code, undefined);
    assert.equal(calls[0].mode, 'list');
    assert.equal(calls[0].country_iso, 'us');
  });

  test('rejects a bad request before spending anything', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const h = { Authorization: 'Bearer admin' };

    for (const body of [
      {},
      { seed: '   ' },
      { seed: 'x', country_iso: 'usa' },
      { seed: 'x', mode: 'bulk' },
      { seed: 'x', limit: 0 },
      { seed: 'x', limit: 5000 },
      { seed: 'x', location_code: -2 },
    ]) {
      const r = await app.post('/api/v1/keyword-finder/discover', body, h);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.code, 'VALIDATION_ERROR');
    }
    assert.equal(calls.length, 0);
  });

  test('an unusable location code is a 400 that names itself, not a 500', async () => {
    const { router } = build({
      countryCode: async () => {
        throw new Error('no country row for "zz" in the Google Ads location list');
      },
    });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.post('/api/v1/keyword-finder/discover', { seed: 'x', country_iso: 'zz' }, { Authorization: 'Bearer admin' });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /no country row/);
  });

  test('provider failures map to the shared stable codes', async () => {
    const { router } = build({
      discover: async () => {
        throw new DataForSeoError({ kind: 'timeout', level: 'transport', endpoint: 'related_keywords', message: 'slow', retryable: false });
      },
    });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.post('/api/v1/keyword-finder/discover', { seed: 'x' }, { Authorization: 'Bearer admin' });
    assert.equal(r.status, 504);
    assert.equal(r.body.code, 'KEYWORD_DATA_TIMEOUT');
  });

  test('an unexpected failure does not leak its message to the client', async () => {
    const { router } = build({
      discover: async () => {
        throw new Error('postgres://user:secret@host blew up');
      },
    });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.post('/api/v1/keyword-finder/discover', { seed: 'x' }, { Authorization: 'Bearer admin' });
    assert.equal(r.status, 500);
    assert.equal(r.body.code, 'KEYWORD_FINDER_ERROR');
    assert.ok(!/secret/.test(JSON.stringify(r.body)));
  });

  test('the result is returned flat beside success, as the panel reads it', async () => {
    const { router } = build({
      discover: async () => emptyResult({ notice: 'Not enough search data for Austin, Texas.', keywords_without_data: 2 }),
    });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.post('/api/v1/keyword-finder/discover', { seed: 'x' }, { Authorization: 'Bearer admin' });
    assert.equal(r.body.notice, 'Not enough search data for Austin, Texas.');
    assert.equal(r.body.keywords_without_data, 2);
    assert.ok(Array.isArray(r.body.items));
  });
});

describe('GET /locations', () => {
  test('returns matches for a query', async () => {
    const { router } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.get('/api/v1/keyword-finder/locations?country=us&q=austin', { Authorization: 'Bearer admin' });
    assert.equal(r.status, 200);
    assert.equal(r.body.locations[0].location_code, 1026201);
  });

  test('requires a query rather than returning a whole country', async () => {
    const { router } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.get('/api/v1/keyword-finder/locations?country=us', { Authorization: 'Bearer admin' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'VALIDATION_ERROR');
  });
});

describe('limit', () => {
  test('both modes accept 1 to 100 and refuse anything outside it', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const h = { Authorization: 'Bearer admin' };

    for (const mode of ['list', 'recommend'] as const) {
      for (const limit of [1, 50, 100]) {
        const r = await app.post('/api/v1/keyword-finder/discover', { seed: 'x', mode, limit }, h);
        assert.equal(r.status, 200, `${mode} ${limit}`);
        assert.equal(calls[calls.length - 1].limit, limit);
        assert.equal(calls[calls.length - 1].mode, mode);
      }
      for (const limit of [0, -1, 101, 1000]) {
        const r = await app.post('/api/v1/keyword-finder/discover', { seed: 'x', mode, limit }, h);
        assert.equal(r.status, 400, `${mode} ${limit}`);
        assert.equal(r.body.code, 'VALIDATION_ERROR');
      }
    }
  });

  test('omitting it falls back to the mode default', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    await app.post('/api/v1/keyword-finder/discover', { seed: 'x', mode: 'list' }, { Authorization: 'Bearer admin' });
    assert.equal(calls[0].limit, undefined, 'the service applies the mode default, not the route');
  });
});

describe('serp_check', () => {
  test('defaults to off, so a search never spends SERP money by accident', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    await app.post('/api/v1/keyword-finder/discover', { seed: 'x' }, { Authorization: 'Bearer admin' });
    assert.equal(calls[0].serp_check, 'off');
  });

  test('passes through when asked for, and refuses anything else', async () => {
    const { router, calls } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const h = { Authorization: 'Bearer admin' };

    const ok = await app.post('/api/v1/keyword-finder/discover', { seed: 'x', serp_check: 'top' }, h);
    assert.equal(ok.status, 200);
    assert.equal(calls[0].serp_check, 'top');

    const bad = await app.post('/api/v1/keyword-finder/discover', { seed: 'x', serp_check: 'yes' }, h);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'VALIDATION_ERROR');
  });
});

/** Recording runs after the response is sent; let it finish before looking. */
const settle = () => new Promise((r) => setImmediate(r));
const H = { Authorization: 'Bearer admin' };

describe('search log', () => {
  test('a successful search is recorded with what was asked, what it cost and where the volumes came from', async () => {
    const searches = createMemorySearchLog();
    const { router } = build({ searches, discover: async () => emptyResult({ cost_usd: 0.12, level_used: AUSTIN }) });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    await app.post('/api/v1/keyword-finder/discover', { seed: 'Leather Wallets', location_code: 1026201, mode: 'recommend', limit: 20, serp_check: 'top' }, H);
    await settle();

    const [s] = await searches.recent({ limit: 10 });
    assert.equal(s.source, 'admin');
    assert.equal(s.status, 'ok');
    assert.equal(s.seed, 'Leather Wallets');
    assert.equal(s.requested_location_code, 1026201);
    assert.equal(s.level_used_code, 1026201);
    assert.equal(s.mode, 'recommend');
    assert.equal(s.list_limit, 20);
    assert.equal(s.serp_check, 'top');
    assert.equal(s.dataforseo_cost_usd, 0.12);
    assert.deepEqual(s.cost_breakdown, { labs_related: 0.02, labs_overview: 0.01, ads_volume: 0, serp_check: 0 });
    assert.equal(s.website_id, null);
    assert.ok(s.duration_ms >= 0);
  });

  test('a failed search is recorded with the code the client was sent', async () => {
    const searches = createMemorySearchLog();
    const { router } = build({
      searches,
      discover: async () => {
        throw new DataForSeoError({ kind: 'timeout', level: 'transport', endpoint: 'related_keywords', message: 'slow', retryable: false });
      },
    });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.post('/api/v1/keyword-finder/discover', { seed: 'x' }, H);
    await settle();

    const [s] = await searches.recent({ limit: 10 });
    assert.equal(s.status, 'error');
    assert.equal(s.error_code, r.body.code);
    assert.equal(s.error_code, 'KEYWORD_DATA_TIMEOUT');
    assert.equal(s.dataforseo_cost_usd, null, 'unknown, not zero');
  });

  test('a request refused by validation is not a search and is not recorded', async () => {
    const searches = createMemorySearchLog();
    const { router } = build({ searches });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    await app.post('/api/v1/keyword-finder/discover', { seed: '   ' }, H);
    await settle();
    assert.equal((await searches.recent({ limit: 10 })).length, 0);
  });

  test('a log that cannot write never fails the search; the failure is logged', async () => {
    const lines: string[] = [];
    const broken: FinderSearchLog = {
      record: async () => {
        throw new Error('db down');
      },
      recent: async () => [],
      get: async () => null,
      summary: async () => {
        throw new Error('unused');
      },
    };
    const { router } = build({ searches: broken, log: (l) => lines.push(l) });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.post('/api/v1/keyword-finder/discover', { seed: 'x' }, H);
    await settle();
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    assert.ok(lines.some((l) => /could not record the search: db down/.test(l)));
  });

  test('GET /searches: the cost summary and recent searches, filterable; admin only', async () => {
    const searches = createMemorySearchLog();
    const { router } = build({ searches });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    await app.post('/api/v1/keyword-finder/discover', { seed: 'a' }, H);
    await app.post('/api/v1/keyword-finder/discover', { seed: 'b' }, H);
    await settle();

    assert.equal((await app.get('/api/v1/keyword-finder/searches')).status, 401);

    const r = await app.get('/api/v1/keyword-finder/searches?days=7', H);
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    assert.deepEqual(r.body.searches.map((s: any) => s.seed), ['b', 'a']);
    assert.equal(r.body.summary.days, 7);
    assert.equal(r.body.summary.searches, 2);
    assert.equal(r.body.summary.dataforseo_cost_usd, 0.06);
    assert.equal(r.body.summary.per_search_usd, 0.03);

    assert.equal((await app.get('/api/v1/keyword-finder/searches?limit=1', H)).body.searches.length, 1);
    assert.equal((await app.get('/api/v1/keyword-finder/searches?source=site', H)).body.searches.length, 0);
    for (const q of ['limit=0', 'limit=500', 'source=plugin', 'days=0', 'days=400']) {
      const bad = await app.get(`/api/v1/keyword-finder/searches?${q}`, H);
      assert.equal(bad.status, 400, q);
      assert.equal(bad.body.code, 'VALIDATION_ERROR');
    }
  });

  test('GET /searches/:id: one search with its results; 404 and 400 otherwise', async () => {
    const searches = createMemorySearchLog();
    const { router } = build({ searches });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    await app.post('/api/v1/keyword-finder/discover', { seed: 'a' }, H);
    await settle();
    const [s] = await searches.recent({ limit: 1 });

    assert.equal((await app.get(`/api/v1/keyword-finder/searches/${s.id}`)).status, 401);
    const r = await app.get(`/api/v1/keyword-finder/searches/${s.id}`, H);
    assert.equal(r.status, 200);
    assert.equal(r.body.search.seed, 'a');
    assert.deepEqual(r.body.search.results, { items: [], near_me: [], excluded: [] });
    assert.equal((await app.get('/api/v1/keyword-finder/searches/9999', H)).status, 404);
    assert.equal((await app.get('/api/v1/keyword-finder/searches/abc', H)).status, 400);
  });

  test('a read that fails is a 500 that does not leak the error', async () => {
    const broken: FinderSearchLog = {
      record: async () => {},
      recent: async () => {
        throw new Error('postgres://user:secret@host');
      },
      get: async () => {
        throw new Error('postgres://user:secret@host');
      },
      summary: async () => {
        throw new Error('postgres://user:secret@host');
      },
    };
    const { router } = build({ searches: broken });
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    for (const path of ['/api/v1/keyword-finder/searches', '/api/v1/keyword-finder/searches/1']) {
      const r = await app.get(path, H);
      assert.equal(r.status, 500, path);
      assert.equal(r.body.code, 'SEARCH_LOG_ERROR');
      assert.ok(!/secret/.test(JSON.stringify(r.body)));
    }
  });

  test('a record that cannot even be built is logged and dropped, never thrown into the route', () => {
    const lines: string[] = [];
    let wrote = false;
    const store = createMemorySearchLog();
    store.record = async () => {
      wrote = true;
    };
    assert.doesNotThrow(() =>
      recordSearch(
        () => store,
        () => {
          throw new TypeError("Cannot read properties of undefined (reading 'map')");
        },
        (l) => lines.push(l),
      ),
    );
    assert.equal(wrote, false);
    assert.match(lines[0], /search not recorded: Cannot read properties/);
  });

  test('a server built without a log says so', async () => {
    const { router } = build();
    app = await startTestApp([['/api/v1/keyword-finder', router]]);
    const r = await app.get('/api/v1/keyword-finder/searches', H);
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'SEARCH_LOG_UNAVAILABLE');
  });
});
