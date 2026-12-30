import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { RequestHandler } from 'express';
import { startTestApp, type TestApp } from '../test/helpers/http-app.js';
import { createKeywordPlanAdminRouter, createKeywordPlanSiteRouter, createKeywordPlanUserRouter, businessCoordinate, planAreaFor, PLAN_INSUFFICIENT_CODE } from './keyword-plan.handler.js';
import { FINDER_DAILY_LIMIT_CODE } from './keyword-finder.handler.js';
import { createMemoryPlanStore, type PlanStore } from '../models/keyword-plans.js';
import { createMemoryFinderUsage } from '../models/keyword-finder-usage.js';
import type { GeoService, GeoStep } from '../services/keyword-data/keyword-geo.service.js';
import type { FinderItem, FinderResult } from '../services/keyword-data/keyword-finder.service.js';
import type { SerpSignal } from '../services/keyword-data/serp-signal.service.js';

const pluginAuth: RequestHandler = (req, res, next) => {
  if (req.header('x-api-key') !== 'site-key') return res.status(401).json({ success: false });
  (req as any).user = { id: 3 };
  (req as any).website = { id: 7, domain: 'bayroofing.com' };
  next();
};
const KEY = { 'x-api-key': 'site-key' };
const TAMPA: GeoStep = { location_code: 1015214, location_name: 'Tampa,Florida,United States', location_type: 'City', parent_code: 21142, depth: 0 };

const item = (keyword: string, over: Partial<FinderItem> = {}): FinderItem => ({
  keyword, is_seed: false, national_volume: 1000, local_volume: 90, volume_used: 90, volume_scope: 'local', keyword_difficulty: 10,
  difficulty_reported: 10, intent: 'commercial', opportunity_score: 60, light: 'green', light_label: 'Easy win', serp: null, reason: '',
  long_tail: false, relevance: null, ...over,
});
const result = (items: FinderItem[]): FinderResult => ({
  seed: 'roof repair', mode: 'list', items, level_used: TAMPA, country_location_code: 2840, notice: null, geo_ladder: [], keywords_without_data: 0,
  serp_checked: 0, cost_usd: 0.3, cost_breakdown: { labs_related: 0, labs_overview: 0, ads_volume: 0, serp_check: 0 }, rules: {} as FinderResult['rules'],
  relevance: { ran: false, prompt_version: null, kept: 0, dropped: 0, unchecked: 0, cached: 0, cost_usd: 0 }, excluded: [],
  cleaned: { other_place: 0, firm_name: 0, variants_merged: 0 }, near_me: [],
});
const signal = (keyword: string): SerpSignal => ({
  keyword, organic_count: 10, shopping_units: 0, has_ai_overview: false, ugc_results: 0, article_viable: true, has_local_pack: true,
  local_pack: [{ name: 'Rival Roofing', rating: 4.9, reviews: 300 }], questions: ['How much is a roof repair?'], ai_sources: [],
  top: Array.from({ length: 10 }, (_, i) => ({ rank: i + 1, site: `f${i}.com`, title: null, is_ugc: false, page: `f${i}.com/${keyword}` })),
});

let app: TestApp | null = null;
afterEach(async () => {
  const a = app;
  app = null;
  await a?.close();
});

function build(opts: { price?: number; afford?: boolean; limit?: number; discover?: () => Promise<FinderResult>; articles?: (websiteId: number) => Promise<Array<{ id: number; created_at: string; parameters: string | null }>> } = {}) {
  const store = createMemoryPlanStore();
  const usage = createMemoryFinderUsage();
  const jobs: Array<Promise<void>> = [];
  const charged: Array<{ amount: number }> = [];
  const refunded: Array<{ amount: number; reason: string }> = [];
  const discovered: unknown[] = [];
  const checkedWhere: unknown[] = [];
  const tracked: unknown[] = [];
  const untracked: number[] = [];
  const geo = {
    async countryLocationCode() { return 2840; },
    async searchLocations() { return [TAMPA]; },
    async resolveLadder() { return [TAMPA]; },
  } as unknown as GeoService;
  const router = createKeywordPlanSiteRouter({
    auth: pluginAuth,
    finder: () => ({ discover: async (p: unknown) => { discovered.push(p); return opts.discover ? opts.discover() : result([item('roof repair tampa')]); } }) as never,
    geo: () => geo,
    configured: () => true,
    usage: () => usage,
    dailyLimit: () => opts.limit ?? 5,
    store: () => store,
    checker: (where) => { checkedWhere.push(where); return { check: async (k: string) => signal(k), spent: () => 0.0035 }; },
    billing: {
      price: () => opts.price ?? 0,
      reserve: async (_u, amount) => { if (opts.afford === false) return false; charged.push({ amount }); return true; },
      refund: async (_u, amount, reason) => { refunded.push({ amount, reason }); },
    },
    track: async (t) => { tracked.push(t); return 41; },
    untrack: async (id) => { untracked.push(id); },
    background: (job) => { jobs.push(job()); },
    articles: opts.articles,
    log: () => {},
  });
  return { router, store, usage, jobs, charged, refunded, discovered, checkedWhere, tracked, untracked };
}

const BODY = { seed: 'roof repair', service_area: { kind: 'towns', towns: ['Tampa, FL', 'Brandon, FL'] }, state_hint: 'FL', business: { niche: 'Roofing', business_type: 'Roofer' } };
const PATH = '/api/v1/keyword-finder/site/plans';

describe('POST /site/plans', () => {
  test('answers at once with the plan id; the plan fills in behind; the user sees pages, no numbers', async () => {
    const b = build({ price: 14 });
    app = await startTestApp([[PATH, b.router]]);
    const r = await app.post(PATH, BODY, KEY);
    assert.equal(r.status, 202);
    assert.deepEqual(r.body.data, { plan_id: 1, status: 'running', credits_charged: 14 });
    await Promise.all(b.jobs);
    const got = await app.get(`${PATH}/1`, KEY);
    assert.equal(got.status, 200);
    assert.equal(got.body.data.status, 'ready');
    assert.equal(got.body.data.items[0].page_label, 'Service page');
    assert.deepEqual(got.body.data.items[0].map_firms, [{ name: 'Rival Roofing', rating: 4.9, reviews: 300 }]);
    assert.doesNotMatch(JSON.stringify(got.body), /"(score|score_parts|chance|demand|volume|cost_usd)"/);
    assert.deepEqual(b.charged, [{ amount: 14 }]);
    assert.equal(b.refunded.length, 0);
  });

  test('the search runs as a plan: Google ideas, the place filter, no per-row first-page check; page one from the business city', async () => {
    const b = build();
    app = await startTestApp([[PATH, b.router]]);
    await app.post(PATH, BODY, KEY);
    await Promise.all(b.jobs);
    const p = b.discovered[0] as Record<string, any>;
    assert.equal(p.serp_check, 'off');
    assert.equal(p.limit, 1000, 'a plan looks at up to 1,000 keywords, not 100');
    assert.equal(p.large, true, 'and keeps every one of Google\'s ideas');
    assert.equal(p.google_ideas.location_code, TAMPA.location_code);
    assert.equal(p.place_filter.kind, 'towns');
    const where = b.checkedWhere[0] as Record<string, any>;
    assert.equal(where.location_code, TAMPA.location_code);
    assert.match(where.location_coordinate, /^27\.\d+,-82\.\d+,10000$/);
  });

  test('not enough credits: 402 before any paid call, and the day\'s search is given back', async () => {
    const b = build({ price: 14, afford: false, limit: 1 });
    app = await startTestApp([[PATH, b.router]]);
    const r = await app.post(PATH, BODY, KEY);
    assert.equal(r.status, 402);
    assert.equal(r.body.code, PLAN_INSUFFICIENT_CODE);
    assert.equal(b.discovered.length, 0);
    assert.ok(await b.usage.reserve(7, 1), 'the daily slot was released');
  });

  test('the daily cap applies to plans too', async () => {
    const b = build({ limit: 1 });
    app = await startTestApp([[PATH, b.router]]);
    assert.equal((await app.post(PATH, BODY, KEY)).status, 202);
    const r = await app.post(PATH, BODY, KEY);
    assert.equal(r.status, 429);
    assert.equal(r.body.code, FINDER_DAILY_LIMIT_CODE);
  });

  test('a failed search: the plan says so and the credits come back', async () => {
    const b = build({ price: 14, discover: async () => { throw new Error('labs down'); } });
    app = await startTestApp([[PATH, b.router]]);
    await app.post(PATH, BODY, KEY);
    await Promise.all(b.jobs);
    const got = await app.get(`${PATH}/1`, KEY);
    assert.equal(got.body.data.status, 'failed');
    assert.equal(got.body.data.credits_refunded, true);
    assert.deepEqual(b.refunded.map((x) => x.amount), [14]);
  });

  test('needs the plugin credentials', async () => {
    const b = build();
    app = await startTestApp([[PATH, b.router]]);
    assert.equal((await app.post(PATH, BODY)).status, 401);
    assert.equal((await app.get(PATH)).status, 401);
  });
});

describe('plan pages', () => {
  async function ready() {
    const b = build();
    app = await startTestApp([[PATH, b.router]]);
    await app!.post(PATH, BODY, KEY);
    await Promise.all(b.jobs);
    const plan = (await app!.get(`${PATH}/1`, KEY)).body.data;
    return { b, itemId: plan.items[0].id as number };
  }

  test('dismissed and restored; the list counts pages, written and published', async () => {
    const { itemId } = await ready();
    assert.equal((await app!.post(`${PATH}/items/${itemId}/status`, { status: 'dismissed' }, KEY)).status, 200);
    assert.equal((await app!.get(`${PATH}/1`, KEY)).body.data.items[0].can_write, false);
    assert.equal((await app!.post(`${PATH}/items/${itemId}/status`, { status: 'gone' }, KEY)).status, 400);
    const list = (await app!.get(PATH, KEY)).body.data;
    assert.deepEqual([list[0].pages, list[0].written, list[0].published], [1, 0, 0]);
  });

  test('published: tracked at the business\'s location, not nationally', async () => {
    const { b, itemId } = await ready();
    const r = await app!.post(`${PATH}/items/${itemId}/published`, { url: 'https://bayroofing.com/roof-repair-tampa' }, KEY);
    assert.equal(r.status, 200);
    assert.deepEqual(b.tracked, [{ domain: 'bayroofing.com', keyword: 'roof repair tampa', location_code: TAMPA.location_code, label: 'plan 1' }]);
    const got = (await b.store.get(1, {}))!.items[0];
    assert.equal(got.status, 'published');
    assert.equal(got.rank_target_id, 41);
  });

  test('published, found by the article the page was written for; an article from no plan is not an error', async () => {
    const { b, itemId } = await ready();
    await b.store.linkGeneration(itemId, 3, 555);
    const r = await app!.post(`${PATH}/published`, { generation_id: 555, url: 'https://bayroofing.com/roof-repair-tampa' }, KEY);
    assert.equal(r.status, 200);
    assert.equal((await b.store.get(1, {}))!.items[0].status, 'published');
    assert.equal(b.tracked.length, 1);
    const none = await app!.post(`${PATH}/published`, { generation_id: 999, url: 'https://bayroofing.com/x' }, KEY);
    assert.deepEqual(none.body, { success: true, data: { plan_item: null } });
  });

  test("another site's plan is not found", async () => {
    const { b } = await ready();
    const other = createKeywordPlanSiteRouter({
      auth: (req, _res, next) => { (req as any).user = { id: 9 }; (req as any).website = { id: 99 }; next(); },
      finder: () => ({ discover: async () => result([]) }) as never, geo: () => ({}) as GeoService, configured: () => true,
      usage: () => createMemoryFinderUsage(), dailyLimit: () => 5, store: () => b.store, checker: () => ({ check: async (k) => signal(k), spent: () => 0 }), log: () => {},
    });
    const app2 = await startTestApp([[PATH, other]]);
    try {
      assert.equal((await app2.get(`${PATH}/1`)).status, 404);
    } finally {
      await app2.close();
    }
  });
});

describe('the CMS: a user\'s plans', () => {
  test('only the signed-in user\'s plans', async () => {
    const store: PlanStore = createMemoryPlanStore();
    await store.create({ user_id: 3, website_id: 7, seed: 'a', country_iso: 'us', service_area: {}, area_label: 'Tampa', business: null, credits_charged: 14, rank_location_code: null });
    await store.create({ user_id: 4, website_id: 8, seed: 'b', country_iso: 'us', service_area: {}, area_label: null, business: null, credits_charged: 0, rank_location_code: null });
    const router = createKeywordPlanUserRouter({ auth: (req, _res, next) => { (req as any).appUser = { id: 3 }; next(); }, store: () => store, log: () => {} });
    app = await startTestApp([['/api/v1/keyword-plans', router]]);
    const list = (await app.get('/api/v1/keyword-plans')).body.data;
    assert.deepEqual(list.map((p: { seed: string }) => p.seed), ['a']);
    assert.equal((await app.get('/api/v1/keyword-plans/2')).status, 404);
    assert.equal((await app.get('/api/v1/keyword-plans/1')).body.data.website_id, 7);
  });
});

describe('helpers', () => {
  test('the plan area: towns, states and the label; the business city\'s Census point', () => {
    const a = planAreaFor('us', { kind: 'towns', towns: ['Tampa, FL', 'Brandon'], states: [] }, 'Tampa, Florida and 1 more town', 'FL');
    assert.deepEqual(a.town_names, ['Tampa', 'Brandon']);
    assert.deepEqual(a.state_names, ['Florida']);
    assert.equal(a.filter?.kind, 'towns');
    assert.deepEqual(planAreaFor('us', { kind: 'statewide', towns: [], states: ['FL', 'GA'] }, 'Florida and Georgia').state_names, ['Florida', 'Georgia']);
    assert.equal(businessCoordinate('ca', { kind: 'towns', towns: ['Toronto'], states: [] }), null);
    assert.equal(businessCoordinate('us', { kind: 'nationwide', towns: [], states: [] }), null);
  });

  test('local proof (change 6): the business city, and every town its Proof names', () => {
    const area = { kind: 'towns' as const, towns: ['Tampa, FL', 'Brandon', 'Riverview'], states: [] };
    assert.deepEqual(planAreaFor('us', area, null, 'FL').proof_towns, ['tampa']);
    assert.deepEqual(planAreaFor('us', area, null, 'FL', 'Licensed since 2009. Over 300 roofs replaced in Brandon.').proof_towns, ['tampa', 'brandon']);
  });
});

describe('admin plan tester (/keyword-finder/plans)', () => {
  const ADMIN_PATH = '/api/v1/keyword-finder/plans';
  const adminAuth: RequestHandler = (req, res, next) => (req.header('x-admin') === 'yes' ? next() : res.status(401).json({ success: false }));
  const ADMIN = { 'x-admin': 'yes' };

  function buildAdmin(store: PlanStore = createMemoryPlanStore()) {
    const jobs: Array<Promise<void>> = [];
    const discovered: unknown[] = [];
    const geo = {
      async countryLocationCode() { return 2840; },
      async searchLocations() { return [TAMPA]; },
      async resolveLadder() { return [TAMPA]; },
    } as unknown as GeoService;
    const router = createKeywordPlanAdminRouter({
      auth: adminAuth,
      configured: () => true,
      finder: () => ({ discover: async (p: unknown) => { discovered.push(p); return result([item('roof repair tampa'), item('roof leak repair')]); } }) as never,
      geo: () => geo,
      store: () => store,
      checker: () => ({ check: async (k: string) => signal(k), spent: () => 0.0035 }),
      background: (job) => { jobs.push(job()); },
      log: () => {},
    });
    return { router, store, jobs, discovered };
  }

  test('admins only', async () => {
    const b = buildAdmin();
    app = await startTestApp([[ADMIN_PATH, b.router]]);
    assert.equal((await app.post(ADMIN_PATH, BODY, {})).status, 401);
    assert.equal((await app.get(ADMIN_PATH, {})).status, 401);
  });

  test('runs a real plan, free, with every figure: score parts, page-one evidence, costs, the user view and the search', async () => {
    const b = buildAdmin();
    app = await startTestApp([[ADMIN_PATH, b.router]]);
    const r = await app.post(ADMIN_PATH, BODY, ADMIN);
    assert.equal(r.status, 202);
    assert.equal(r.body.data.plan_id, 1);
    await Promise.all(b.jobs);
    const p = b.discovered[0] as Record<string, any>;
    assert.equal(p.google_ideas.location_code, TAMPA.location_code, 'the same search as the plugin: Google ideas at the business city');
    assert.equal(p.place_filter.kind, 'towns');

    const got = await app.get(`${ADMIN_PATH}/1`, ADMIN);
    assert.equal(got.status, 200);
    const d = got.body.data;
    assert.equal(d.plan.status, 'ready');
    assert.equal(d.plan.source, 'admin');
    assert.equal(d.plan.credits_charged, 0);
    assert.ok(d.plan.dataforseo_cost_usd > 0);
    assert.equal(typeof d.items[0].score, 'number');
    assert.equal(d.items[0].score_parts.page_one.top.length, 10);
    assert.equal(d.items[0].score_parts.page_one.map_pack, true);
    assert.equal(d.user_view.items[0].page_label, 'Service page');
    assert.equal(d.search.items.length, 2, 'the full search behind the plan');

    const list = await app.get(ADMIN_PATH, ADMIN);
    assert.equal(list.body.data[0].source, 'admin');
    assert.equal(list.body.data[0].pages, d.items.length);
  });

  test("lists real sites' plans too, and opens one (no keyword list for a plan that never ran)", async () => {
    const store = createMemoryPlanStore();
    const id = await store.create({ user_id: 3, website_id: 7, seed: 'gutters', country_iso: 'us', service_area: {}, area_label: 'Tampa, FL', business: null, credits_charged: 14, rank_location_code: 1015214 });
    const b = buildAdmin(store);
    app = await startTestApp([[ADMIN_PATH, b.router]]);
    const list = await app.get(ADMIN_PATH, ADMIN);
    assert.equal(list.body.data[0].source, 'site');
    assert.equal(list.body.data[0].website_id, 7);
    const got = await app.get(`${ADMIN_PATH}/${id}`, ADMIN);
    assert.equal(got.body.data.plan.source, 'site');
    assert.equal(got.body.data.search, null);
    // A site plan's list, once saved, opens in the admin panel too (it was admin plans only, in memory).
    await store.saveSearch(id, { items: [{ keyword: 'gutter cleaning tampa' }], near_me: [], excluded: [] });
    assert.equal((await app.get(`${ADMIN_PATH}/${id}`, ADMIN)).body.data.search.items[0].keyword, 'gutter cleaning tampa');
    assert.equal((await app.get(`${ADMIN_PATH}/999`, ADMIN)).status, 404);
  });

  test('a bad body is refused before anything runs', async () => {
    const b = buildAdmin();
    app = await startTestApp([[ADMIN_PATH, b.router]]);
    assert.equal((await app.post(ADMIN_PATH, { seed: '' }, ADMIN)).status, 400);
    assert.equal(b.discovered.length, 0);
  });
});

describe('what is already written for each page (31 Dec 2026)', () => {
  test('articles for the page and for its keyword, from this site only; a failed lookup still shows the plan', async () => {
    const asked: number[] = [];
    const b = build({
      articles: async (w) => {
        asked.push(w);
        return [
          { id: 9, created_at: '2026-12-30T10:00:00.000Z', parameters: JSON.stringify({ seed_keyword: 'Roof  Repair Tampa', title: 'Roof repair in Tampa: what it costs' }) },
          { id: 8, created_at: '2026-12-29T10:00:00.000Z', parameters: JSON.stringify({ seed_keyword: 'something else', title: 'Other' }) },
          { id: 7, created_at: '2026-12-28T10:00:00.000Z', parameters: 'not json' },
        ];
      },
    });
    app = await startTestApp([[PATH, b.router]]);
    await app.post(PATH, BODY, KEY);
    await Promise.all(b.jobs);
    const got = await app.get(`${PATH}/1`, KEY);
    assert.deepEqual(asked, [7], 'the site of the key');
    assert.deepEqual(got.body.data.items[0].articles, [{ generation_id: 9, title: 'Roof repair in Tampa: what it costs', created_at: '2026-12-30T10:00:00.000Z', for_page: false }]);

    const failing = build({ articles: async () => { throw new Error('db down'); } });
    const app2 = await startTestApp([[PATH, failing.router]]);
    try {
      await app2.post(PATH, BODY, KEY);
      await Promise.all(failing.jobs);
      const g2 = await app2.get(`${PATH}/1`, KEY);
      assert.equal(g2.status, 200);
      assert.deepEqual(g2.body.data.items[0].articles, []);
    } finally {
      await app2.close();
    }
  });
});

describe('POST /site/plans/articles (31 Dec 2026)', () => {
  test('articles per keyword, in the order asked; a generation for plan page 1 does not match keyword 1', async () => {
    const b = build({
      articles: async () => [
        { id: 5, created_at: '2026-12-30T00:00:00.000Z', parameters: JSON.stringify({ seed_keyword: 'gas water heater', title: 'Gas heaters', plan_item_id: 1 }) },
      ],
    });
    app = await startTestApp([[PATH, b.router]]);
    const r = await app.post(`${PATH}/articles`, { keywords: ['leak repair', 'Gas Water Heater'] }, KEY);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.articles[0], []);
    assert.equal(r.body.data.articles[1][0].title, 'Gas heaters');
    assert.equal(r.body.data.articles[1][0].for_page, false);
    assert.equal((await app.post(`${PATH}/articles`, { keywords: 'x' }, KEY)).status, 400);
  });
});

describe('DELETE /site/plans/:id (31 Dec 2026)', () => {
  test('a finished plan of this site is hidden; its tracking stops unless another plan uses it', async () => {
    const b = build();
    app = await startTestApp([[PATH, b.router]]);
    await app.post(PATH, BODY, KEY);
    await app.post(PATH, BODY, KEY);
    await Promise.all(b.jobs);
    const one = await b.store.get(1, { website_id: 7 });
    const two = await b.store.get(2, { website_id: 7 });
    await b.store.markPublished(one!.items[0].id, { website_id: 7 }, 'https://example.com/a', 41);
    await b.store.markPublished(two!.items[0].id, { website_id: 7 }, 'https://example.com/a', 41);

    const r = await app.request('DELETE', `${PATH}/1`, undefined, KEY);
    assert.equal(r.status, 200);
    assert.deepEqual(b.untracked, [], 'plan 2 still tracks target 41');
    assert.equal((await app.get(`${PATH}/1`, KEY)).status, 404);
    assert.deepEqual((await app.get(PATH, KEY)).body.data.map((p: { id: number }) => p.id), [2]);
    assert.equal((await app.request('DELETE', `${PATH}/1`, undefined, KEY)).status, 404, 'already deleted');

    assert.equal((await app.request('DELETE', `${PATH}/2`, undefined, KEY)).status, 200);
    assert.deepEqual(b.untracked, [41], 'no saved plan tracks it any more');
  });

  test('a running plan, another site\'s plan, or no migration yet: not deleted', async () => {
    const b = build({ discover: () => new Promise(() => {}) });
    app = await startTestApp([[PATH, b.router]]);
    await app.post(PATH, BODY, KEY);
    assert.equal((await app.request('DELETE', `${PATH}/1`, undefined, KEY)).status, 404, 'still running');
    assert.equal((await app.request('DELETE', `${PATH}/99`, undefined, KEY)).status, 404);

    const { DeleteUnavailableError } = await import('../models/keyword-plans.js');
    const store = b.store;
    store.remove = async () => { throw new DeleteUnavailableError(); };
    const r = await app.request('DELETE', `${PATH}/1`, undefined, KEY);
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'PLAN_DELETE_UNAVAILABLE');
  });
});

