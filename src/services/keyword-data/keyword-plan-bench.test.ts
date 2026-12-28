import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { belongsOn, duplicatePages, scorePlanBench, BENCH_TARGET, BENCH_THIN_CAP, BENCH_THIN_LIST } from './keyword-plan-bench.js';
import type { PlanPage } from './keyword-plan.js';
import type { FinderItem } from './keyword-finder.service.js';

function page(main: string, over: Partial<PlanPage> = {}): PlanPage {
  return {
    page_type: 'service', main_keyword: main, supporting: [], demand_label: 'Steady', demand: 50, demand_measured: true, chance: 0.5, score: 10,
    score_parts: { demand: 50, intent: 1, chance: 0.5, customer_value: 1, adjustments: 1, page_one: null }, outline: ['a?', 'b?', 'c?'],
    local_details: [], map_firms: [{ name: 'X', rating: 5, reviews: 10 }], ai_summary: false, checked: true, ...over,
  };
}
const kw = (keyword: string, demand = 50, over: Partial<FinderItem> = {}): FinderItem => ({
  keyword, is_seed: false, national_volume: null, local_volume: demand, volume_used: demand, volume_scope: 'local', keyword_difficulty: 10, difficulty_reported: 10,
  intent: 'commercial', opportunity_score: 50, light: 'green', light_label: '', serp: null, reason: '', long_tail: false, relevance: null, estimated_demand: demand, ...over,
});
/** Long-tail keywords with no demand: they make a list long enough to judge without moving any score. */
const longTail = (n: number) => Array.from({ length: n }, (_, i) => kw(`dog grooming question ${i}`, 0, { long_tail: true, light: 'yellow' }));
const salon = { niche: 'Pet Services', business_type: 'Pet grooming', services: 'dog grooming, cat grooming', description: 'Salon by appointment.' };
const ignore = new Set(['pet', 'grooming', 'services']);

describe('keyword plan benchmark', () => {
  test('a clean plan for its list scores full marks', () => {
    const pages = [page('pet grooming', { supporting: ['best groomer near me'] }), page('cat grooming', { supporting: ['cat grooming prices'] }), page('dog nail trimming'), page('dog bath'), page('puppy grooming')];
    const list = [kw('pet grooming'), kw('best groomer near me'), kw('cat grooming'), kw('cat grooming prices'), kw('dog nail trimming'), kw('dog bath'), kw('puppy grooming'), ...longTail(BENCH_THIN_LIST)];
    const s = scorePlanBench({ pages, list, business: salon, ignoreWords: ignore });
    assert.equal(s.total, 100, JSON.stringify(s.parts));
    assert.ok(BENCH_TARGET <= 100);
  });

  test('a plan from a search that found almost nothing is capped below the target, and says why', () => {
    const s = scorePlanBench({ pages: [page('college admissions consulting')], list: [kw('college admissions consulting', 0, { is_seed: true })], business: salon });
    assert.equal(s.total, BENCH_THIN_CAP);
    assert.ok(s.total < BENCH_TARGET);
    assert.match(s.parts.find((p) => p.key === 'coverage')!.notes.join(' '), /found only 1 usable keyword/);
  });

  test('plan 4 faults each cost points, with reasons naming the pages', () => {
    const pages = [
      page('mobile grooming', { supporting: ['cat grooming', 'groomer'] }),
      page('the dog groomer', { checked: false, outline: [], map_firms: [] }),
      page('dog groomers close to me', { checked: false, outline: [], map_firms: [] }),
    ];
    const s = scorePlanBench({ pages, list: null, business: salon, ignoreWords: ignore });
    const part = (k: string) => s.parts.find((p) => p.key === k)!;
    assert.ok(part('distinct').points < 20 && /same as page 2/.test(part('distinct').notes.join(' ')));
    assert.ok(part('cohesion').points < 15 && /"cat grooming"/.test(part('cohesion').notes.join(' ')));
    assert.ok(part('fit').points < 15 && /mobile/.test(part('fit').notes.join(' ')));
    assert.ok(part('checked').points < 15);
    assert.ok(part('ready').points < 10);
    assert.ok(s.total < BENCH_TARGET);
  });

  test('a page way down the plan for a service the business does not offer costs a third of one in the first ten', () => {
    const offered = Array.from({ length: 12 }, (_, i) => page(`service ${i}`));
    const top = scorePlanBench({ pages: [page('mobile grooming'), ...offered], list: null, business: salon });
    const low = scorePlanBench({ pages: [...offered, page('mobile grooming')], list: null, business: salon });
    const fit = (s: typeof top) => s.parts.find((p) => p.key === 'fit')!.points;
    assert.ok(fit(low) > fit(top));
  });

  test('cohesion: half of the main words; the core page takes one more word unless that need has its own page', () => {
    assert.equal(belongsOn('dog nail trimming', 'dog paw trimmer'), true);
    assert.equal(belongsOn('dog nail trimming', 'dog spa'), false);
    assert.equal(belongsOn('pet grooming', 'large dog grooming', ignore), false);
    assert.equal(belongsOn('pet grooming', 'dog grooming services', ignore), true);
    assert.equal(belongsOn('pet grooming', 'dog grooming services', ignore, new Set(['dog'])), false);
  });

  test('duplicates: the same need, unless page one shows they differ', () => {
    const top = (sites: string[]) => sites.map((s, i) => ({ rank: i + 1, site: s, title: null, kind: 'local_firm' as const, in_area: true }));
    const evidence = (sites: string[]) => ({ keyword: 'k', map_pack: true, shopping_units: 0, ai_overview: false, local_results: 0, beatable: 5, hard: 0, top: top(sites) });
    const parts = (sites: string[]) => ({ demand: 1, intent: 1, chance: 0.5, customer_value: 1, adjustments: 1, page_one: evidence(sites) });
    assert.equal(duplicatePages([page('dog groomer'), page('the dog groomer')], ignore).length, 1);
    assert.equal(
      duplicatePages([page('dog nail trimming', { score_parts: parts(['a', 'b', 'c', 'd']) }), page('nail trimmer for dogs', { score_parts: parts(['w', 'x', 'y', 'z']) })], ignore).length,
      0,
    );
  });

  test('coverage counts a search served by a page with the same need, and leaves out product searches', () => {
    const pages = [page('pet grooming')];
    const list = [kw('pet grooming', 100), kw('best pet grooming near me', 100), kw('dog nail clippers', 1000)];
    const serp = new Map([['dog nail clippers', { top: [], shopping_units: 2, has_local_pack: false }]]);
    const s = scorePlanBench({ pages, list, business: salon, ignoreWords: ignore, serp });
    assert.equal(s.parts.find((p) => p.key === 'coverage')!.notes.some((n) => /%/.test(n)), false);
  });
});
