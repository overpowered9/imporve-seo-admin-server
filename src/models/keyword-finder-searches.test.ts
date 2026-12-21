/**
 * The Keyword Finder search log (migration 030): what a record keeps, the cost summary, and how
 * the Postgres store behaves when the table is missing or the database stumbles.
 *
 * What is being protected:
 *  1. A record keeps what the tracker needs later (each kept keyword with its verdict, the near-me
 *     list, what the relevance check dropped and why) and the cost by step.
 *  2. A failed search is recorded with its cost unknown (null), never as $0.
 *  3. The summary prices successful searches only: failures count as searches but not in the
 *     per-search price.
 *  4. A missing table switches the log to memory once, with one log line. Any other database error
 *     does NOT: it is thrown, and the next search goes back to the database.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeSql } from '../test/helpers/fake-sql.js';
import type { FinderItem, FinderResult } from '../services/keyword-data/keyword-finder.service.js';
import { SCORING_DEFAULTS } from '../services/keyword-data/keyword-scoring.js';
import {
  createMemorySearchLog,
  createPostgresSearchLog,
  groupSearches,
  isMissingTable,
  searchRecordFromError,
  searchRecordFromResult,
  summarize,
  type SearchMeta,
  type SearchRecord,
} from './keyword-finder-searches.js';

const META: SearchMeta = {
  source: 'site',
  website_id: 7,
  user_id: 3,
  seed: 'dentist',
  country_iso: 'us',
  requested_town: 'Palo Alto, CA',
  requested_location_code: 1014109,
  mode: 'list',
  list_limit: 100,
  serp_check: 'top',
  business: { niche: 'Dental', business_type: 'Dentist' },
  duration_ms: 8123,
};

function item(over: Partial<FinderItem>): FinderItem {
  return {
    keyword: 'k', is_seed: false, national_volume: 6600, local_volume: 10, volume_used: 10, volume_scope: 'local',
    keyword_difficulty: 25, difficulty_reported: 25, intent: 'informational', opportunity_score: 12, light: 'yellow',
    light_label: 'Worth it', serp: null, reason: 'r', long_tail: false,
    relevance: { customer_search: true, reason: 'patient need', source: 'model' }, ...over,
  };
}

function result(): FinderResult {
  return {
    seed: 'dentist',
    mode: 'list',
    items: [
      item({ keyword: 'dentist', volume_used: 480, keyword_difficulty: 45, opportunity_score: 23, light: 'green' }),
      item({
        keyword: 'teeth whitening cost', light: 'red', intent: 'commercial',
        serp: { keyword: 'teeth whitening cost', organic_count: 3, shopping_units: 6, has_ai_overview: false, ugc_results: 0, article_viable: false, top: [] },
      }),
      item({ keyword: 'what type of dentist do i need', long_tail: true, volume_used: null, opportunity_score: null, volume_scope: 'national' }),
    ],
    level_used: { location_code: 1014109, location_name: 'Palo Alto,California,United States', location_type: 'City', parent_code: 21137, depth: 0 },
    country_location_code: 2840,
    notice: null,
    geo_ladder: [],
    keywords_without_data: 1,
    serp_checked: 2,
    cost_usd: 0.1626,
    cost_breakdown: { labs_related: 0.0238, labs_overview: 0.0101, ads_volume: 0.09, serp_check: 0.0387 },
    rules: SCORING_DEFAULTS as FinderResult['rules'],
    relevance: { ran: true, prompt_version: 'relevance-v2', kept: 4, dropped: 76, unchecked: 0, cached: 0, cost_usd: 0.0686 },
    excluded: [{ keyword: 'dentist salary', national_volume: 27100, keyword_difficulty: null, difficulty_reported: 0, intent: 'informational', relevance: { customer_search: false, reason: 'career', source: 'model' }, dropped_by: 'relevance' }],
    cleaned: { other_place: 0, firm_name: 0, variants_merged: 0 },
    near_me: [item({ keyword: 'dentist near me', volume_used: 720 })],
  };
}

const missingTable = () => Object.assign(new Error('relation "keyword_finder_searches" does not exist'), { code: '42P01' });

describe('building a record', () => {
  test('a successful search keeps the verdicts, the near-me list, the drops and the cost by step', () => {
    const r = searchRecordFromResult(META, result());
    assert.equal(r.status, 'ok');
    assert.equal(r.error_code, null);
    assert.equal(r.seed, 'dentist');
    assert.equal(r.requested_town, 'Palo Alto, CA');
    assert.equal(r.level_used_code, 1014109);
    assert.equal(r.volume_scope, 'local');
    assert.deepEqual([r.returned, r.near_me, r.dropped, r.unchecked, r.no_data, r.serp_checked], [3, 1, 76, 0, 1, 2]);
    assert.equal(r.dataforseo_cost_usd, 0.1626);
    assert.equal(r.ai_cost_usd, 0.0686);
    assert.deepEqual(r.cost_breakdown, { labs_related: 0.0238, labs_overview: 0.0101, ads_volume: 0.09, serp_check: 0.0387 });
    assert.equal(r.relevance_prompt, 'relevance-v2');

    assert.deepEqual(r.results?.items[0], { k: 'dentist', light: 'green', vol: 480, scope: 'local', kd: 45, intent: 'informational', score: 23, long_tail: false, serp_ok: null });
    assert.equal(r.results?.items[1].serp_ok, false, 'the first-page verdict is kept when it ran');
    assert.equal(r.results?.items[2].vol, null);
    assert.equal(r.results?.items[2].long_tail, true);
    assert.deepEqual(r.results?.near_me, ['dentist near me']);
    assert.deepEqual(r.results?.excluded, [{ k: 'dentist salary', customer_search: false, reason: 'career', by: 'relevance' }]);
  });

  test('a national search says so', () => {
    const r = searchRecordFromResult({ ...META, requested_town: null, requested_location_code: null }, { ...result(), level_used: null });
    assert.equal(r.volume_scope, 'national');
    assert.equal(r.level_used_code, null);
  });

  test('a failed search keeps what was asked and leaves the cost unknown, not zero', () => {
    const r = searchRecordFromError(META, 'KEYWORD_DATA_TIMEOUT');
    assert.equal(r.status, 'error');
    assert.equal(r.error_code, 'KEYWORD_DATA_TIMEOUT');
    assert.equal(r.seed, 'dentist');
    assert.equal(r.requested_location_code, 1014109);
    assert.equal(r.dataforseo_cost_usd, null);
    assert.equal(r.ai_cost_usd, null);
    assert.equal(r.results, null);
  });
});

describe('summary', () => {
  test('prices successful searches only; failures are counted but not priced', () => {
    const rows: Array<Pick<SearchRecord, 'source' | 'status' | 'dataforseo_cost_usd' | 'ai_cost_usd'>> = [
      { source: 'site', status: 'ok', dataforseo_cost_usd: 0.16, ai_cost_usd: 0.07 },
      { source: 'site', status: 'ok', dataforseo_cost_usd: 0.12, ai_cost_usd: 0.05 },
      { source: 'site', status: 'error', dataforseo_cost_usd: null, ai_cost_usd: null },
      { source: 'admin', status: 'ok', dataforseo_cost_usd: 0.3, ai_cost_usd: 0.1 },
    ];
    const s = summarize(groupSearches(rows), 30);
    assert.equal(s.days, 30);
    assert.equal(s.searches, 4);
    assert.equal(s.ok, 3);
    assert.equal(s.errors, 1);
    assert.equal(s.dataforseo_cost_usd, 0.58);
    assert.equal(s.ai_cost_usd, 0.22);
    assert.equal(s.per_search_usd, 0.266667, '(0.58 + 0.22) / 3 successful searches');
    assert.deepEqual(s.by_source.site, { searches: 3, dataforseo_cost_usd: 0.28, ai_cost_usd: 0.12 });
    assert.deepEqual(s.by_source.admin, { searches: 1, dataforseo_cost_usd: 0.3, ai_cost_usd: 0.1 });
  });

  test('with no successful searches there is no per-search price', () => {
    assert.equal(summarize([], 7).per_search_usd, null);
    assert.equal(summarize(groupSearches([{ source: 'site', status: 'error', dataforseo_cost_usd: null, ai_cost_usd: null }]), 7).per_search_usd, null);
  });
});

describe('memory store', () => {
  test('newest first, filtered, without the stored results; get returns them', async () => {
    const store = createMemorySearchLog();
    await store.record(searchRecordFromResult(META, result()));
    await store.record(searchRecordFromResult({ ...META, source: 'admin', website_id: null, seed: 'braces' }, result()));
    await store.record(searchRecordFromError({ ...META, website_id: 9, seed: 'implants' }, 'KEYWORD_FINDER_ERROR'));

    const all = await store.recent({ limit: 50 });
    assert.deepEqual(all.map((s) => s.seed), ['implants', 'braces', 'dentist']);
    assert.ok(all.every((s) => !('results' in s)), 'the list leaves the stored results out');

    assert.deepEqual((await store.recent({ limit: 50, source: 'site' })).map((s) => s.seed), ['implants', 'dentist']);
    assert.deepEqual((await store.recent({ limit: 50, website_id: 7 })).map((s) => s.seed), ['dentist']);
    assert.deepEqual((await store.recent({ limit: 1 })).map((s) => s.seed), ['implants']);

    const one = await store.get(all[2].id);
    assert.equal(one?.results?.items.length, 3);
    assert.equal(await store.get(999), null);
  });

  test('the summary window drops searches older than it', async () => {
    let t = new Date('2026-12-01T00:00:00Z');
    const store = createMemorySearchLog(() => t);
    await store.record(searchRecordFromResult(META, result()));
    t = new Date('2026-12-05T00:00:00Z');
    await store.record(searchRecordFromResult(META, result()));
    assert.equal((await store.summary(30)).searches, 2);
    assert.equal((await store.summary(2)).searches, 1);
  });

  test('keeps a bounded number of searches', async () => {
    const store = createMemorySearchLog(undefined, 3);
    for (const seed of ['a', 'b', 'c', 'd']) await store.record(searchRecordFromError({ ...META, seed }, 'X'));
    assert.deepEqual((await store.recent({ limit: 50 })).map((s) => s.seed), ['d', 'c', 'b']);
  });
});

describe('Postgres store', () => {
  test('writes one row, with the JSON columns as JSON and the cost unrounded', async () => {
    const db = createFakeSql();
    const store = createPostgresSearchLog(db, () => {});
    await store.record(searchRecordFromResult(META, result()));

    const [insert] = db.matching(/INSERT INTO keyword_finder_searches/);
    assert.ok(insert, 'one insert');
    assert.match(insert.text, /\?::text::jsonb/, 'JSON goes in as text cast to jsonb, not as a postgres.js object');
    const p = insert.params;
    assert.ok(p.includes('dentist'));
    assert.ok(p.includes(0.1626));
    assert.ok(p.includes(0.0686));
    const json = p.filter((v) => typeof v === 'string' && v.startsWith('{')).map((v) => JSON.parse(v));
    assert.ok(json.some((j) => j.labs_related === 0.0238), 'cost_breakdown');
    assert.ok(json.some((j) => Array.isArray(j.items) && j.items.length === 3), 'results');
    assert.ok(json.some((j) => j.niche === 'Dental'), 'business');
  });

  test('reads convert NUMERIC strings back to numbers', async () => {
    const db = createFakeSql().when(/FROM keyword_finder_searches WHERE id = \?/, [
      {
        id: '41', created_at: new Date('2026-12-05T10:00:00Z'), source: 'site', website_id: 7, user_id: 3, seed: 'dentist',
        country_iso: 'us', requested_town: 'Palo Alto, CA', requested_location_code: 1014109, level_used_code: 1014109,
        level_used_name: 'Palo Alto,California,United States', volume_scope: 'local', mode: 'list', list_limit: 100,
        serp_check: 'top', business: null, status: 'ok', error_code: null, returned: 3, near_me: 1, dropped: 76,
        unchecked: 0, no_data: 1, serp_checked: 2, dataforseo_cost_usd: '0.162600', ai_cost_usd: '0.068600',
        cost_breakdown: { labs_related: 0.0238 }, relevance_prompt: 'relevance-v2', duration_ms: 8123, results: { items: [], near_me: [], excluded: [] },
      },
    ]);
    const s = await createPostgresSearchLog(db, () => {}).get(41);
    assert.equal(s?.id, 41);
    assert.equal(s?.created_at, '2026-12-05T10:00:00.000Z');
    assert.equal(s?.dataforseo_cost_usd, 0.1626);
    assert.equal(s?.ai_cost_usd, 0.0686);
    assert.deepEqual(s?.results, { items: [], near_me: [], excluded: [] });
  });

  test('the summary is built from the grouped SQL totals', async () => {
    const db = createFakeSql().when(/GROUP BY source, status/, [
      { source: 'site', status: 'ok', searches: 2, dfs: 0.28, ai: 0.12 },
      { source: 'site', status: 'error', searches: 1, dfs: 0, ai: 0 },
    ]);
    const s = await createPostgresSearchLog(db, () => {}).summary(30);
    assert.equal(s.searches, 3);
    assert.equal(s.ok, 2);
    assert.equal(s.per_search_usd, 0.2);
    assert.deepEqual(db.matching(/GROUP BY/)[0].params, [30]);
  });

  test('a missing table switches to memory once, says so once, and keeps working', async () => {
    const lines: string[] = [];
    const db = createFakeSql().failOn(/keyword_finder_searches/, missingTable());
    const store = createPostgresSearchLog(db, (l) => lines.push(l));

    await store.record(searchRecordFromResult(META, result()));
    await store.record(searchRecordFromError({ ...META, seed: 'braces' }, 'X'));
    const recent = await store.recent({ limit: 10 });
    assert.deepEqual(recent.map((s) => s.seed), ['braces', 'dentist'], 'kept in memory');
    assert.equal((await store.summary(30)).searches, 2);
    assert.equal(lines.length, 1, 'one log line, not one per search');
    assert.match(lines[0], /migration 030/);
    assert.equal(db.queries.length, 1, 'stops asking the database after it learns the table is missing');
  });

  test('any other database error is thrown, and the next search tries the database again', async () => {
    const lines: string[] = [];
    const db = createFakeSql().failOnce(/INSERT INTO keyword_finder_searches/, new Error('connection terminated unexpectedly'));
    const store = createPostgresSearchLog(db, (l) => lines.push(l));

    await assert.rejects(store.record(searchRecordFromResult(META, result())), /connection terminated/);
    await store.record(searchRecordFromResult(META, result()));
    assert.equal(db.countMatching(/INSERT INTO keyword_finder_searches/), 2, 'the second search went to the database');
    assert.equal(lines.length, 0, 'no switch to memory');
  });

  test('a read that fails for another reason is thrown, not answered from an empty memory', async () => {
    const db = createFakeSql().failOn(/GROUP BY source, status/, new Error('timeout'));
    await assert.rejects(createPostgresSearchLog(db, () => {}).summary(30), /timeout/);
  });

  test('isMissingTable recognises undefined_table and nothing else', () => {
    assert.equal(isMissingTable(missingTable()), true);
    assert.equal(isMissingTable(Object.assign(new Error('x'), { code: '57P01' })), false);
    assert.equal(isMissingTable(new Error('relation does not exist')), false, 'by code, not by message');
    assert.equal(isMissingTable(null), false);
  });
});
