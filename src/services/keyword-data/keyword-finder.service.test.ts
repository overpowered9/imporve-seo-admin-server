/**
 * The Keyword Finder pipeline, against fake Labs and geo services. No network, no credentials.
 *
 * What is being protected:
 *  1. Discovery comes from the keyword database, so rows arrive with numbers attached — the exact
 *     failure of the gpt-4o generator this replaces (14 of 30 rows blank on a real pull).
 *  2. The seed the user typed never silently disappears.
 *  3. Local figures are used and labelled as local; national ones are never passed off as local.
 *  4. Unscored rows sort last, not into the middle where they would read as mediocre.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createKeywordFinderService, FINDER_DEFAULTS, reasonFor } from './keyword-finder.service.js';
import type { DataForSeoClient } from './dataforseo.client.js';
import type { GeoService, GeoStep } from './keyword-geo.service.js';

const US = 2840;
const AUSTIN: GeoStep = {
  location_code: 1026201,
  location_name: 'Austin,Texas,United States',
  location_type: 'City',
  parent_code: 21176,
  depth: 0,
};

type Row = { keyword: string; volume: number | null; kd: number | null; intent: string | null };

function labsFor(seedRow: Row | null, related: Row[], capture?: { depth?: number; limit?: number }): DataForSeoClient {
  const toItem = (r: Row) => ({
    keyword: r.keyword,
    keyword_info: { search_volume: r.volume },
    keyword_properties: { keyword_difficulty: r.kd },
    search_intent_info: { main_intent: r.intent },
  });
  return {
    async keywordOverview() {
      return {
        result: [{ items: seedRow ? [toItem(seedRow)] : [] }],
        cost: 0.012,
        latencyMs: 1,
        taskId: 't',
        attempts: 1,
      } as never;
    },
    async relatedKeywords(params) {
      if (capture) {
        capture.depth = params.depth;
        capture.limit = params.limit;
      }
      return {
        result: [{ items: related.map((r) => ({ keyword_data: toItem(r) })) }],
        cost: 0.0156,
        latencyMs: 1,
        taskId: 't',
        attempts: 1,
      } as never;
    },
    async searchIntent() {
      return { result: [], cost: 0, latencyMs: 1, taskId: 't', attempts: 1 } as never;
    },
  };
}

function geoFor(
  volumes: Record<string, number | null>,
  opts: { level?: GeoStep | null; notice?: string | null } = {},
): GeoService & { calls: number } {
  const svc = {
    calls: 0,
    async searchLocations() {
      return [];
    },
    async resolveLadder() {
      return [AUSTIN];
    },
    async localVolumes(params: { keywords: string[] }) {
      svc.calls += 1;
      return {
        level_used: opts.level === undefined ? AUSTIN : opts.level,
        ladder: [],
        items: params.keywords.map((k) => ({ keyword: k, search_volume: k in volumes ? volumes[k] : null })),
        notice: opts.notice ?? null,
        requests: 1,
        cost_usd: 0.09,
        skipped_keywords: [],
      };
    },
  };
  return svc as unknown as GeoService & { calls: number };
}

const RELATED: Row[] = [
  { keyword: 'best leather wallets for men', volume: 4400, kd: 9, intent: 'commercial' },
  { keyword: 'leather wallets for women', volume: 14800, kd: 35, intent: 'transactional' },
  { keyword: 'how to clean a leather wallet', volume: 720, kd: 4, intent: 'informational' },
  { keyword: 'louis vuitton wallet', volume: 60500, kd: 70, intent: 'navigational' },
];

const SEED_ROW: Row = { keyword: 'leather wallets', volume: 9900, kd: 28, intent: 'commercial' };

describe('discovery', () => {
  test('every row arrives with data, unlike the generator this replaces', async () => {
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US });

    assert.equal(r.keywords_without_data, 0);
    assert.equal(r.items.length, RELATED.length + 1);
    assert.ok(r.items.every((i) => i.keyword_difficulty !== null && i.national_volume !== null));
  });

  test('the seed the user typed is always present, even when Labs knows nothing about it', async () => {
    const finder = createKeywordFinderService({ labs: labsFor(null, RELATED), log: () => {} });
    const r = await finder.discover({ seed: 'Leather Wallets', country_iso: 'us', country_location_code: US });

    const seed = r.items.find((i) => i.is_seed);
    assert.ok(seed, 'the seed must never silently disappear');
    assert.equal(seed.keyword, 'leather wallets', 'normalised');
    assert.equal(seed.opportunity_score, null);
    assert.equal(seed.light, 'yellow'); // D5: no data at all is long-tail (Possible), never red
    assert.equal(seed.long_tail, true);
  });

  test('an empty seed is refused rather than paid for', async () => {
    const finder = createKeywordFinderService({ labs: labsFor(null, []), log: () => {} });
    await assert.rejects(() => finder.discover({ seed: '   ', country_iso: 'us', country_location_code: US }), /seed is required/);
  });

  test('mode sets the list size, and depth follows the size', async () => {
    const capture: { depth?: number; limit?: number } = {};
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED, capture), log: () => {} });

    await finder.discover({ seed: 'x', country_iso: 'us', country_location_code: US, mode: 'recommend' });
    assert.equal(capture.limit, FINDER_DEFAULTS.limit.recommend);
    assert.equal(capture.depth, 2, 'a short list does not need the expensive depth');

    await finder.discover({ seed: 'x', country_iso: 'us', country_location_code: US, mode: 'list' });
    assert.equal(capture.limit, FINDER_DEFAULTS.limit.list);
    assert.equal(capture.depth, 3, 'depth 2 tops out around 72 keywords');
  });
});

describe('ranking', () => {
  test('best opportunity first, unscored rows last', async () => {
    const withBlank = [...RELATED, { keyword: 'vegan alternatives to leather wallets', volume: null, kd: null, intent: null }];
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, withBlank), log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US });

    const scores = r.items.map((i) => i.opportunity_score);
    const scored = scores.filter((s): s is number => s !== null);
    assert.deepEqual(scored, [...scored].sort((a, b) => b - a), 'descending');
    assert.equal(scores[scores.length - 1], null, 'unmeasured goes last, not into the middle');
    assert.equal(r.keywords_without_data, 1);
  });

  test('a navigational head term is red however big it is', async () => {
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US });
    const lv = r.items.find((i) => i.keyword === 'louis vuitton wallet');
    assert.equal(lv?.light, 'red');
  });
});

describe('local volume', () => {
  test('a town figure is used, labelled local, and the national figure is kept beside it', async () => {
    const geo = geoFor({ 'best leather wallets for men': 90, 'leather wallets': 40 });
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), geo, log: () => {} });

    const r = await finder.discover({
      seed: 'leather wallets',
      country_iso: 'us',
      country_location_code: US,
      location_code: AUSTIN.location_code,
    });

    assert.equal(r.level_used?.location_code, AUSTIN.location_code);
    const row = r.items.find((i) => i.keyword === 'best leather wallets for men')!;
    assert.equal(row.volume_scope, 'local');
    assert.equal(row.local_volume, 90);
    assert.equal(row.national_volume, 4400, 'the national figure is not thrown away');
    assert.equal(row.volume_used, 90, 'the score is computed from the local figure');
    assert.match(row.reason, /90 searches a month in Austin/);
  });

  test('90 a month in a town is a green, where it would be a yellow nationally', async () => {
    const geo = geoFor({ 'best leather wallets for men': 90 });
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), geo, log: () => {} });
    const local = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US, location_code: AUSTIN.location_code });
    assert.equal(local.items.find((i) => i.keyword === 'best leather wallets for men')?.light, 'green');
  });

  test('no local level asked for means no Google Ads request at all', async () => {
    const geo = geoFor({});
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), geo, log: () => {} });

    await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US });
    assert.equal(geo.calls, 0);

    // Passing the country's own code is a national request, not a local one.
    await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US, location_code: US });
    assert.equal(geo.calls, 0);
  });

  test('when local data fails entirely the figures stay national and say so', async () => {
    const geo = geoFor({}, { level: null, notice: 'No local search data came back for Austin, Texas. The figures shown are national.' });
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), geo, log: () => {} });

    const r = await finder.discover({
      seed: 'leather wallets',
      country_iso: 'us',
      country_location_code: US,
      location_code: AUSTIN.location_code,
    });

    assert.equal(r.level_used, null);
    assert.match(r.notice ?? '', /figures shown are national/);
    const row = r.items.find((i) => i.keyword === 'best leather wallets for men')!;
    assert.equal(row.volume_scope, 'national', 'a national figure is never dressed up as local');
    assert.equal(row.volume_used, 4400);
    assert.ok(!/in Austin/.test(row.reason));
  });

  test('asking for a town without the geo service is a programming error, not a silent national result', async () => {
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), log: () => {} });
    await assert.rejects(
      () => finder.discover({ seed: 'x', country_iso: 'us', country_location_code: US, location_code: AUSTIN.location_code }),
      /needs the geo service/,
    );
  });
});

describe('reasonFor', () => {
  const row = {
    keyword: 'k',
    is_seed: false,
    national_volume: 500,
    local_volume: null,
    volume_used: 500,
    volume_scope: 'national' as const,
    keyword_difficulty: 10,
    difficulty_reported: 10,
    intent: 'commercial' as const,
    opportunity_score: 50,
    light: 'green' as const,
    serp: null,
  };

  test('says plainly what is known and never implies what is not', () => {
    assert.match(reasonFor(row, null), /About 500 searches a month, and the pages ranking for it are weak/);
    assert.match(reasonFor({ ...row, keyword_difficulty: 40 }, null), /established pages to get past/);
    assert.match(reasonFor({ ...row, keyword_difficulty: 80 }, null), /dominated by strong sites/);
    assert.match(reasonFor({ ...row, keyword_difficulty: null }, null), /how hard it is to rank for is unknown/);
    // D5 (23 Nov 2026): no figure (or a reported 0) at this level is long-tail, not "nobody searches".
    assert.match(reasonFor({ ...row, volume_used: 0 }, null), /Long-tail: too few searches for Google to report a figure\. Difficulty 10\./);
    assert.match(reasonFor({ ...row, volume_used: null, keyword_difficulty: null }, null), /Long-tail: .*Difficulty unknown\./);
  });

  test('names the town only when the figure is actually a town figure', () => {
    assert.match(reasonFor({ ...row, volume_scope: 'local', volume_used: 60 }, 'Austin'), /in Austin/);
    assert.ok(!/in Austin/.test(reasonFor(row, 'Austin')));
  });
});

describe('a reported difficulty of 0', () => {
  // Measured on live data: "leather wallets" scored 0 at 27,100 searches/month while "best
  // leather wallets" scored 3 at 1,600. A head term is never easier than its own modifier, so a
  // 0 cannot be read as "trivial". It is treated as unknown instead.
  const ZEROS: Row[] = [
    { keyword: 'leather wallets for women', volume: 14800, kd: 0, intent: 'transactional' },
    { keyword: 'best leather wallets', volume: 1600, kd: 3, intent: 'commercial' },
    { keyword: 'vegan wallet alternatives', volume: null, kd: null, intent: null },
  ];

  test('is kept as reported but not used for scoring', async () => {
    const finder = createKeywordFinderService({ labs: labsFor(null, ZEROS), log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US });

    const row = r.items.find((i) => i.keyword === 'leather wallets for women')!;
    assert.equal(row.difficulty_reported, 0, 'nothing is hidden');
    assert.equal(row.keyword_difficulty, null, 'but it is not treated as a measurement');
  });

  test('can never be green, however good the volume and intent', async () => {
    const finder = createKeywordFinderService({ labs: labsFor(null, ZEROS), log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US });

    const row = r.items.find((i) => i.keyword === 'leather wallets for women')!;
    assert.equal(row.light, 'yellow', '14,800 transactional searches is real demand, but we cannot call it easy');
    assert.match(row.reason, /could not be measured/);
    assert.match(row.reason, /check it before committing/);
  });

  test('a measured low difficulty is still green', async () => {
    const finder = createKeywordFinderService({ labs: labsFor(null, ZEROS), log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US });

    const row = r.items.find((i) => i.keyword === 'best leather wallets')!;
    assert.equal(row.keyword_difficulty, 3);
    assert.equal(row.light, 'green', 'the rule must not swallow genuine easy wins');
  });

  test('is distinguished from a keyword with no data at all', async () => {
    const finder = createKeywordFinderService({ labs: labsFor(null, ZEROS), log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US });

    const blank = r.items.find((i) => i.keyword === 'vegan wallet alternatives')!;
    assert.equal(blank.difficulty_reported, null);
    assert.equal(blank.light, 'yellow'); // D5: a keyword with no data is long-tail (Possible)
    assert.match(blank.reason, /Long-tail/);
  });
});

describe('the optional SERP check', () => {
  const SHOPPING = { keyword: 'leather wallets for women', organic_count: 2, shopping_units: 6, has_ai_overview: true, ugc_results: 0, article_viable: false, top: [] };
  const FORUMS = { keyword: 'water heater repair cost', organic_count: 7, shopping_units: 0, has_ai_overview: true, ugc_results: 3, article_viable: true, top: [] };

  function serpSvc(byKeyword: Record<string, any>, opts: { fail?: string } = {}) {
    const calls: string[] = [];
    return {
      calls,
      check: async ({ keyword }: { keyword: string }) => {
        calls.push(keyword);
        if (opts.fail === keyword) throw new Error('provider exploded');
        return { signal: { ...(byKeyword[keyword] ?? FORUMS), keyword }, cost_usd: 0.0035 };
      },
    };
  }

  test('is off by default and spends nothing', async () => {
    const serp = serpSvc({});
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), serp, log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US });
    assert.equal(serp.calls.length, 0);
    assert.equal(r.serp_checked, 0);
    assert.ok(r.items.every((i) => i.serp === null));
  });

  test('covers only the top rows, so the cost does not scale with the list', async () => {
    const serp = serpSvc({});
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), serp, log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US, serp_check: 'top' });
    assert.ok(serp.calls.length <= FINDER_DEFAULTS.serpTopN);
    assert.equal(r.serp_checked, serp.calls.length);
    assert.ok(r.cost_usd > 0);
  });

  test('shopping units demote a row that otherwise looked like a win', async () => {
    const serp = serpSvc({ 'leather wallets for women': SHOPPING });
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), serp, log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US, serp_check: 'top' });

    const row = r.items.find((i) => i.keyword === 'leather wallets for women')!;
    assert.equal(row.light, 'red');
    assert.match(row.reason, /Google shows product listings/);
    assert.equal(row.serp?.shopping_units, 6);
  });

  test('forum results promote a row and say why', async () => {
    const serp = serpSvc({ 'how to clean a leather wallet': FORUMS });
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), serp, log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US, serp_check: 'top' });

    const row = r.items.find((i) => i.keyword === 'how to clean a leather wallet')!;
    assert.equal(row.light, 'green');
    assert.match(row.reason, /Forum and social threads hold 3 of the top 7/);
  });

  test('one failed SERP call does not lose the search the user already paid for', async () => {
    const serp = serpSvc({}, { fail: 'leather wallets for women' });
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), serp, log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US, serp_check: 'top' });

    assert.ok(r.items.length > 0);
    assert.equal(r.items.find((i) => i.keyword === 'leather wallets for women')?.serp, null);
    assert.ok(r.serp_checked < serp.calls.length, 'the failure is not counted as a check');
  });

  test('asking for the check without the service is a programming error, not a silent skip', async () => {
    const finder = createKeywordFinderService({ labs: labsFor(SEED_ROW, RELATED), log: () => {} });
    await assert.rejects(
      () => finder.discover({ seed: 'x', country_iso: 'us', country_location_code: US, serp_check: 'top' }),
      /needs the serp service/,
    );
  });
});

describe('resilience', () => {
  // Measured in production: DataForSEO returns transient 500s. A search that throws away the
  // calls that already succeeded also throws away the money they cost.
  function labsWithFailingOverview(): DataForSeoClient {
    const base = labsFor(SEED_ROW, RELATED);
    return {
      ...base,
      async keywordOverview() {
        throw new Error('HTTP 500: upstream hiccup');
      },
    };
  }

  test('a failed seed lookup does not lose the list it came with', async () => {
    const finder = createKeywordFinderService({ labs: labsWithFailingOverview(), log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US });

    assert.equal(r.items.length, RELATED.length + 1, 'the related list survives, plus the seed row');
    assert.ok(r.items.some((i) => i.keyword === 'best leather wallets for men'));

    // The seed is still present, just without its own figures.
    const seed = r.items.find((i) => i.is_seed)!;
    assert.equal(seed.keyword, 'leather wallets');
    assert.equal(seed.light, 'yellow'); // D5: no data at all is long-tail (Possible), never red
    assert.equal(seed.long_tail, true);
  });

  test('a failed related lookup does fail the search, because there is no list without it', async () => {
    const base = labsFor(SEED_ROW, RELATED);
    const labs: DataForSeoClient = {
      ...base,
      async relatedKeywords() {
        throw new Error('HTTP 500: upstream hiccup');
      },
    };
    const finder = createKeywordFinderService({ labs, log: () => {} });
    await assert.rejects(
      () => finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US }),
      /upstream hiccup/,
    );
  });

  test('the cost of a lost call is not billed to the search', async () => {
    const finder = createKeywordFinderService({ labs: labsWithFailingOverview(), log: () => {} });
    const r = await finder.discover({ seed: 'leather wallets', country_iso: 'us', country_location_code: US });
    // related_keywords costs 0.0156 in the fixture; the failed overview's 0.012 is not added.
    assert.equal(r.cost_usd, 0.0156);
  });
});

describe('change 1 and change 3 (Nathan, 23 Nov 2026)', () => {
  const ROWS: Row[] = [
    { keyword: 'dentist cost', volume: 2400, kd: 20, intent: 'commercial' },
    { keyword: 'dentist career path', volume: 390, kd: 7, intent: 'informational' },
    { keyword: 'dentist website design', volume: 590, kd: 9, intent: 'commercial' },
    { keyword: 'emergency dentist sunday', volume: 50, kd: 12, intent: 'transactional' },
    { keyword: 'tooth pain after filling', volume: 880, kd: 18, intent: 'informational' },
  ];
  const DENTIST: Row = { keyword: 'dentist', volume: 1000000, kd: 45, intent: 'informational' };
  const relevance = async (keywords: string[]) => ({
    ran: true,
    verdicts: new Map(keywords.map((k) => [k, { keyword: k, customer_search: /career|website/.test(k) ? false : k === 'tooth pain after filling' ? null : true, reason: /career/.test(k) ? 'wants to become a dentist' : /website/.test(k) ? 'dentists hiring web designers' : 'patient need', source: k === 'tooth pain after filling' ? 'unchecked' : 'model' }])) as any,
    prompt_version: 'keyword_finder_relevance@code#3ee2eb18',
    cost_usd: 0.002, model_calls: 1, cached: 0, unchecked: 1,
  });
  const BUSINESS = { niche: 'Dental/Orthodontics', business_type: 'Dentist' };

  test('dropped and unchecked keywords leave the list (admin keeps them in excluded) and never get a paid lookup (D11)', async () => {
    const geo = geoFor({ dentist: 480, 'dentist cost': 90, 'emergency dentist sunday': 10 });
    let geoKeywords: string[] = [];
    const orig = geo.localVolumes.bind(geo);
    (geo as any).localVolumes = async (p: any) => { geoKeywords = p.keywords; return orig(p); };
    const serpChecked: string[] = [];
    const serp = { check: async (p: { keyword: string }) => { serpChecked.push(p.keyword); return { signal: { keyword: p.keyword, organic_count: 10, shopping_units: 0, has_ai_overview: false, ugc_results: 0, article_viable: true, top: [] }, cost_usd: 0.0035 }; } };
    const finder = createKeywordFinderService({ labs: labsFor(DENTIST, ROWS), geo, serp, relevance, log: () => {} });
    const r = await finder.discover({ seed: 'dentist', country_iso: 'us', country_location_code: US, location_code: AUSTIN.location_code, serp_check: 'top', business: BUSINESS });
    const kept = r.items.map((i) => i.keyword).sort();
    assert.deepEqual(kept, ['dentist', 'dentist cost', 'emergency dentist sunday']);
    assert.deepEqual(r.excluded.map((e) => `${e.keyword}:${e.relevance.customer_search}`).sort(), ['dentist career path:false', 'dentist website design:false', 'tooth pain after filling:null']);
    assert.equal(r.excluded.find((e) => e.keyword === 'dentist career path')!.relevance.reason, 'wants to become a dentist');
    assert.deepEqual(geoKeywords.sort(), kept, 'Google Ads is asked only for kept keywords');
    assert.ok(serpChecked.every((k) => kept.includes(k)), 'the first-page check never runs on a dropped keyword');
    assert.deepEqual({ ran: r.relevance.ran, kept: r.relevance.kept, dropped: r.relevance.dropped, unchecked: r.relevance.unchecked }, { ran: true, kept: 3, dropped: 2, unchecked: 1 });
    assert.ok(r.items.every((i) => i.relevance && i.relevance.customer_search === true));
  });

  test('long-tail (no figure, or a reported 0, at the level used) is kept, labelled, listed after real volume, never red for volume (change 3, D5)', async () => {
    const geo = geoFor({ dentist: 480, 'dentist cost': 0, 'emergency dentist sunday': null });
    const finder = createKeywordFinderService({ labs: labsFor(DENTIST, ROWS), geo, relevance, log: () => {} });
    const r = await finder.discover({ seed: 'dentist', country_iso: 'us', country_location_code: US, location_code: AUSTIN.location_code, business: BUSINESS });
    const order = r.items.map((i) => `${i.keyword}${i.long_tail ? ' (long-tail)' : ''}`);
    assert.deepEqual(order, ['dentist', 'emergency dentist sunday (long-tail)', 'dentist cost (long-tail)'], 'real volume first; long-tail after, easier first (difficulty 12 before 20)');
    const lt = r.items.filter((i) => i.long_tail);
    assert.ok(lt.every((i) => i.volume_used === null && i.opportunity_score === null), 'missing volume is unknown, never 0');
    assert.ok(lt.every((i) => i.light !== 'red'), 'never an automatic Skip for volume');
    assert.equal(r.items.find((i) => i.keyword === 'dentist cost')!.local_volume, 0, 'the reported 0 is still there for the admin view');
  });

  test('without a business the check does not run and every keyword is kept, as before', async () => {
    const finder = createKeywordFinderService({ labs: labsFor(DENTIST, ROWS), relevance, log: () => {} });
    const r = await finder.discover({ seed: 'dentist', country_iso: 'us', country_location_code: US });
    assert.equal(r.relevance.ran, false);
    assert.equal(r.items.length, ROWS.length + 1);
    assert.deepEqual(r.excluded, []);
  });
});

describe('change 4: near-me keywords (Nathan, 23 Nov 2026)', () => {
  const ROWS: Row[] = [
    { keyword: 'dentist near me', volume: 1830000, kd: 49, intent: 'commercial' },
    { keyword: 'dentist cost', volume: 2400, kd: 20, intent: 'commercial' },
    { keyword: 'closest emergency dentist', volume: 880, kd: 15, intent: 'transactional' },
    { keyword: 'dental school near me', volume: 720, kd: 10, intent: 'informational' },
  ];
  const DENTIST: Row = { keyword: 'dentist', volume: 1000000, kd: 45, intent: 'informational' };
  const relevance = async (keywords: string[]) => ({
    ran: true,
    verdicts: new Map(keywords.map((k) => [k, { keyword: k, customer_search: !/school/.test(k), reason: /school/.test(k) ? 'wants to train as a dentist' : 'patient need', source: 'model' }])) as any,
    prompt_version: 'keyword_finder_relevance@code#3ee2eb18',
    cost_usd: 0.002, model_calls: 1, cached: 0, unchecked: 0,
  });

  test('relevant near-me keywords leave the ideas for near_me, are never given the paid first-page check (D11), and an off-target one is dropped, not tipped', async () => {
    const serpChecked: string[] = [];
    const serp = { check: async (p: { keyword: string }) => { serpChecked.push(p.keyword); return { signal: { keyword: p.keyword, organic_count: 10, shopping_units: 0, has_ai_overview: false, ugc_results: 0, article_viable: true, top: [] }, cost_usd: 0.0035 }; } };
    const finder = createKeywordFinderService({ labs: labsFor(DENTIST, ROWS), serp, relevance, log: () => {} });
    const r = await finder.discover({ seed: 'dentist', country_iso: 'us', country_location_code: US, serp_check: 'top', business: { niche: 'Dental', business_type: 'Dentist' } });
    assert.deepEqual(r.near_me.map((i) => i.keyword), ['dentist near me', 'closest emergency dentist']);
    assert.ok(r.near_me.every((i) => i.serp === null && i.national_volume !== null), 'figures kept for the admin, no SERP check');
    assert.deepEqual(r.items.map((i) => i.keyword).sort(), ['dentist', 'dentist cost']);
    assert.ok(serpChecked.every((k) => !/near me|closest/.test(k)), 'no paid check on a near-me keyword');
    assert.deepEqual(r.excluded.map((e) => e.keyword), ['dental school near me']);
  });

  test('the word list comes from the call, then the service, then the default; an empty list keeps everything as ideas', async () => {
    const svc = createKeywordFinderService({ labs: labsFor(DENTIST, ROWS), nearMeTerms: ['cost'], log: () => {} });
    const a = await svc.discover({ seed: 'dentist', country_iso: 'us', country_location_code: US });
    assert.deepEqual(a.near_me.map((i) => i.keyword), ['dentist cost']);
    const b = await svc.discover({ seed: 'dentist', country_iso: 'us', country_location_code: US, near_me_terms: [] });
    assert.deepEqual(b.near_me, []);
    assert.equal(b.items.length, ROWS.length + 1);
  });
});
