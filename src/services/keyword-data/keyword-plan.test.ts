import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlan,
  clusterBySharedResults,
  labelThresholds,
  mergeByNeed,
  modesNotOffered,
  needKey,
  placeByWords,
  resultKey,
  sellsProducts,
  stemWord,
  readPageOne,
  scorePage,
  PLAN_DEFAULTS,
  BUYING_STAGE_WEIGHT,
  START_HERE,
  buyingStage,
  startHere,
  type PlanArea,
} from './keyword-plan.js';
import { readGroupingAnswer, buildGroupingMessage, jsonObjects } from './keyword-plan-grouping.js';
import { runPlan, sweepStalePlans, planView, postTown, NO_PAGES_MESSAGE, FAILED_MESSAGE, noPagesMessage, planErrorCode } from './keyword-plan.runner.js';
import { createMemoryPlanStore } from '../../models/keyword-plans.js';
import { createCachedCheck, createMemorySerpCache } from './keyword-serp-cache.js';
import type { FinderItem, FinderResult } from './keyword-finder.service.js';
import type { SerpSignal, SerpSite } from './serp-signal.service.js';

const AREA: PlanArea = {
  label: 'Tampa, Florida and 1 more town',
  filter: { kind: 'towns', towns: ['Tampa, FL', 'Brandon, FL'], states: ['FL'], state_hint: 'FL' },
  town_names: ['Tampa', 'Brandon'],
  state_names: ['Florida'],
};

function item(keyword: string, over: Partial<FinderItem> = {}): FinderItem {
  return {
    keyword, is_seed: false, national_volume: 1000, local_volume: 50, volume_used: 50, volume_scope: 'local',
    keyword_difficulty: 20, difficulty_reported: 20, intent: 'informational', opportunity_score: 50, light: 'green',
    light_label: 'Easy win', serp: null, reason: '', long_tail: false, relevance: null, cpc: 5, ...over,
  };
}

const site = (s: string, over: Partial<SerpSite> = {}): SerpSite => ({ rank: 1, site: s, title: null, is_ugc: false, page: `${s}/x`, ...over });

function signal(keyword: string, over: Partial<SerpSignal> = {}): SerpSignal {
  return {
    keyword, organic_count: 10, shopping_units: 0, has_ai_overview: false, ugc_results: 0, article_viable: true,
    top: Array.from({ length: 10 }, (_, i) => site(`firm${i}.com`, { page: `firm${i}.com/${keyword.replace(/\s+/g, '-')}` })),
    has_local_pack: false, local_pack: [], questions: [], ai_sources: [], ...over,
  };
}

function result(items: FinderItem[], near_me: FinderItem[] = []): FinderResult {
  return {
    seed: items[0]?.keyword ?? 'x', mode: 'list', items, level_used: null, country_location_code: 2840, notice: null, geo_ladder: [],
    keywords_without_data: 0, serp_checked: 0, cost_usd: 0.2, cost_breakdown: { labs_related: 0, labs_overview: 0, ads_volume: 0, serp_check: 0 },
    rules: {} as FinderResult['rules'], relevance: { ran: true, prompt_version: 'p', kept: 0, dropped: 0, unchecked: 0, cached: 0, cost_usd: 0.003 },
    excluded: [], cleaned: { other_place: 0, firm_name: 0, variants_merged: 0 }, near_me,
  };
}

describe('page one → page type and chance', () => {
  const inArea = (t: string) => /tampa|florida/i.test(t);
  const other = (t: string) => /orlando/i.test(t);

  test('map → service page; 3+ results about the area → local article; else wider; product carousels → skip', () => {
    assert.equal(readPageOne(signal('a', { has_local_pack: true }), inArea, other).page_type, 'service');
    const local = signal('b', { top: [site('a.com', { title: 'Roof repair in Tampa' }), site('b.com', { title: 'Tampa roofers' }), site('c.com', { page: 'c.com/florida-roof-law' }), ...Array.from({ length: 7 }, (_, i) => site(`z${i}.com`))] });
    assert.equal(readPageOne(local, inArea, other).page_type, 'local_article');
    assert.equal(readPageOne(signal('c'), inArea, other).page_type, 'wider_article');
    assert.equal(readPageOne(signal('d', { shopping_units: 2, has_local_pack: true }), inArea, other).page_type, 'skip');
  });

  test('chance: forums, thin directories and other towns are beatable; big national sites are not; local firms count half', () => {
    const top = [
      site('reddit', { is_ugc: true, page: null }), site('expertise.com'), site('x.com', { title: 'Orlando roof repair' }),
      site('angi.com'), site('homeadvisor.com'), site('yelp.com'), ...Array.from({ length: 4 }, (_, i) => site(`localfirm${i}.com`)),
    ];
    const p = readPageOne(signal('e', { top }), inArea, other);
    assert.equal(p.beatable, 3 + 4 * 0.5);
    assert.equal(p.hard, 3);
    assert.equal(p.chance, 0.5);
  });

  test('fewer than ten results: the empty places are open', () => {
    assert.equal(readPageOne(signal('f', { top: [site('angi.com')] }), inArea, other).chance, 0.9);
  });
});

describe('grouping', () => {
  test("a keyword sharing PLAN_DEFAULTS.sharedResults page-one results with a page's main joins it", () => {
    const pages: Record<string, string[]> = {
      'roof repair cost': ['a/1', 'b/1', 'c/1', 'd/1', 'e/1'],
      'how much is roof repair': ['a/1', 'b/1', 'c/1', 'd/1', 'x/9'],
      'roof leak': ['q/1', 'r/1', 'a/1'],
    };
    assert.equal(PLAN_DEFAULTS.sharedResults, 4);
    assert.deepEqual(clusterBySharedResults(Object.keys(pages), (k) => pages[k]), [['roof repair cost', 'how much is roof repair'], ['roof leak']]);
  });

  test('compared with the main only: a chain of overlaps is not one page; the best match wins', () => {
    // b shares 4 with a; c shares 4 with b but only 1 with a: c is its own page.
    const pages: Record<string, string[]> = {
      a: ['1', '2', '3', '4', '5'],
      b: ['1', '2', '3', '4', '6', '7', '8', '9'],
      c: ['5', '6', '7', '8', '9', '10'],
      // d shares 4 with a and 5 with c: it joins c.
      d: ['1', '2', '3', '4', '6', '7', '8', '9', '10'],
    };
    assert.deepEqual(clusterBySharedResults(['a', 'b', 'c'], (k) => pages[k]), [['a', 'b'], ['c']]);
    assert.deepEqual(clusterBySharedResults(['a', 'c', 'd'], (k) => pages[k]), [['a'], ['c', 'd']]);
  });

  test('keywords of different kinds never share a page, whatever page one shows', () => {
    const same = ['1', '2', '3', '4', '5'];
    const kind = (k: string) => (/mobile/.test(k) ? 'mobile' : '');
    assert.deepEqual(clusterBySharedResults(['dog grooming', 'mobile dog grooming'], () => same, 4, kind), [['dog grooming'], ['mobile dog grooming']]);
  });

  test("results without a path are told apart by their title (directories hold page one for every search)", () => {
    assert.equal(resultKey({ site: 'm.yelp.com', page: 'm.yelp.com', title: 'TOP 10 BEST Mobile Pet Grooming' }), 'm.yelp.com|top 10 best mobile pet grooming');
    assert.notEqual(resultKey({ site: 'm.yelp.com', page: 'm.yelp.com', title: 'Best Dog Grooming' }), resultKey({ site: 'm.yelp.com', page: 'm.yelp.com', title: 'Best Cat Grooming' }));
    assert.equal(resultKey({ site: 'a.com', page: 'a.com/blog/roof-cost', title: 'x' }), 'a.com/blog/roof-cost');
  });

  test('need keys: word forms and fillers fold together; questions and price searches are their own need', () => {
    const ignore = new Set(['pet', 'grooming']);
    assert.equal(needKey('dog groomers close to me', ignore), needKey('the dog groomer', ignore));
    assert.equal(needKey('best groomer near me', ignore), '');
    assert.equal(needKey('dog nail clipping', ignore), needKey('dog nails trimming', ignore));
    assert.equal(needKey('automobile accident attorney'), needKey('car accident lawyer'));
    assert.notEqual(needKey('how much does roof repair cost'), needKey('roof repair'));
    assert.notEqual(needKey('roof repair cost'), needKey('roof repair'));
    assert.equal(stemWord('groomers'), 'groom');
    assert.equal(stemWord('grooming'), 'groom');
    assert.equal(stemWord('dogs'), 'dog');
  });

  test('without the model: the core service joins the core page; questions only join questions', () => {
    const r = placeByWords(['pet grooming', 'how to groom a dog'], ['best pet grooming near me', 'how to groom a dog at home', 'dog grooming'], new Set(['pet', 'grooming', 'groom']));
    assert.equal(r.assigned.get('best pet grooming near me'), 0);
    assert.equal(r.assigned.get('how to groom a dog at home'), 1);
    assert.equal(r.assigned.has('dog grooming'), false, 'a service search never joins a question page');
  });

  test('groups asking for the same need merge, unless page one shows they differ', () => {
    const order = ['dog groomer', 'dog groomers close to me', 'roof repair', 'roof repair tampa'];
    const byOrder = (a: string, b: string) => order.indexOf(a) - order.indexOf(b);
    assert.deepEqual(mergeByNeed([['dog groomer'], ['dog groomers close to me']], byOrder), [['dog groomer', 'dog groomers close to me']]);
    assert.deepEqual(mergeByNeed([['roof repair'], ['roof repair tampa']], byOrder, new Set(), () => true), [['roof repair'], ['roof repair tampa']]);
  });

  test('products: two carousels, or one with no map; one beside the map is a local search', () => {
    assert.equal(sellsProducts({ shopping_units: 2, has_local_pack: true }), true);
    assert.equal(sellsProducts({ shopping_units: 1, has_local_pack: false }), true);
    assert.equal(sellsProducts({ shopping_units: 1, has_local_pack: true }), false);
    assert.equal(sellsProducts({ shopping_units: 0, has_local_pack: false }), false);
  });

  test('ways of working the business never mentions', () => {
    const salon = { niche: 'Pet Services', business_type: 'Pet grooming', services: 'dog grooming, nail trimming', description: 'Small salon, by appointment.' };
    assert.deepEqual(modesNotOffered('mobile dog grooming', salon), ['mobile']);
    assert.deepEqual(modesNotOffered('groomers that come to your house', salon), ["at the customer's home"]);
    assert.deepEqual(modesNotOffered('self service dog wash', salon), ['self-service']);
    assert.deepEqual(modesNotOffered('door to door dog grooming', salon), ["at the customer's home"]);
    assert.deepEqual(modesNotOffered('dog nail trimming', salon), []);
    assert.deepEqual(modesNotOffered('mobile dog grooming', { ...salon, description: 'Mobile grooming van, we come to you.' }), []);
    assert.deepEqual(modesNotOffered('mobile dog grooming', null), []);
  });

  test('without the model: a keyword joins the most specific page whose words it has; the rest by shared words', () => {
    const r = placeByWords(['roof repair', 'metal roof repair'], ['metal roof repair tampa', 'roof repair near me', 'gutter cleaning cost', 'cost of gutter cleaning'], new Set());
    assert.equal(r.assigned.get('metal roof repair tampa'), 1);
    assert.equal(r.assigned.get('roof repair near me'), 0);
    assert.deepEqual(r.fresh, [['gutter cleaning cost', 'cost of gutter cleaning']]);
  });

  test("the model's answer: numbers to pages and new topics; unknown numbers ignored, a search placed once", () => {
    const mains = ['roof repair', 'roof replacement'];
    const searches = ['roof leak repair', 'new roof cost', 'gutter cleaning', 'gutter guards'];
    const p = readGroupingAnswer('{"on_page": [[1, 1], [2, 2], [9, 1], [1, 2]], "new_pages": [{"topic": "Gutters", "searches": [3, 4]}]}', mains, searches);
    assert.deepEqual(p.get('roof leak repair'), { page: 0 });
    assert.deepEqual(p.get('new roof cost'), { page: 1 });
    assert.deepEqual(p.get('gutter cleaning'), { topic: 'Gutters' });
    assert.equal(p.size, 4);
    assert.match(buildGroupingMessage({ niche: 'Roofing', business_type: 'Roofer' }, mains, searches), /<pages>\n1\. roof repair\n2\. roof replacement\n<\/pages>/);
  });

  test("an answer split over two JSON objects is read whole (26 Dec 2026: one such answer sent a plan to the words fallback)", () => {
    const mains = ['roof repair'];
    const searches = ['roof leak repair', 'gutter cleaning'];
    const text = '```json\n{"on_page": [[1, 1]]}\n{"new_pages": [{"topic": "Gutters", "searches": [2]}]}\n```';
    const p = readGroupingAnswer(text, mains, searches);
    assert.deepEqual(p.get('roof leak repair'), { page: 0 });
    assert.deepEqual(p.get('gutter cleaning'), { topic: 'Gutters' });
    assert.equal(jsonObjects('note: {"a": "}{"} then {"b": 2}').length, 2);
  });
});

describe('score and label', () => {
  test('demand × buying stage × chance × customer value × map', () => {
    const main = item('roof repair tampa', { intent: 'commercial', estimated_demand: 300, cpc: 20 });
    const p = scorePage(main, [item('roof repair brandon', { estimated_demand: 100, cpc: 10 })], signal('roof repair tampa', { has_local_pack: true }), AREA, 20, {});
    assert.equal(p.page_type, 'service');
    const { page_one, ...figures } = p.score_parts;
    assert.deepEqual(figures, { demand: 400, intent: 1, chance: 0.5, customer_value: 1, adjustments: 1.2, buying_stage: 'hire' });
    // Admin evidence: why the chance is what it is, one entry per result.
    assert.equal(page_one?.keyword, 'roof repair tampa');
    assert.equal(page_one?.map_pack, true);
    assert.equal(page_one?.top.length, 10);
    assert.equal(page_one?.beatable, 5);
    assert.ok(page_one?.top.every((r) => ['ugc', 'thin', 'other_place', 'hard', 'local_firm'].includes(r.kind)));
    assert.equal(p.score, 240);
    assert.equal(p.demand_label, 'Proven');
    assert.ok(p.local_details.some((d) => /Tampa/.test(d)));
    assert.ok(p.local_details.some((d) => /Florida/.test(d)));
  });

  test('an AI summary costs a question nothing (30 Dec 2026); a low bid floors customer value at 0.2', () => {
    const p = scorePage(item('how long does a roof last', { cpc: 0, volume_used: 40, estimated_demand: undefined }), [], signal('x', { has_ai_overview: true }), AREA, 20, {});
    assert.equal(p.score_parts.adjustments, 1);
    assert.equal(p.ai_summary, true, 'still shown on the card');
    assert.equal(p.score_parts.customer_value, 0.2);
    assert.equal(p.page_type, 'wider_article');
  });

  test('labels: Proven / Steady / Niche, easy win / Niche (provisional thresholds, env can move them)', () => {
    assert.deepEqual(labelThresholds({}), { proven: 200, steady: 30, easyChance: 0.5 });
    const t = (demand: number, top?: SerpSite[]) => scorePage(item('k', { volume_used: demand, estimated_demand: undefined }), [], signal('k', top ? { top } : {}), AREA, 5, {}).demand_label;
    assert.equal(t(30), 'Steady');
    assert.equal(t(10), 'Niche, easy win', 'ten local firms: chance 0.5');
    assert.equal(t(10, Array.from({ length: 10 }, () => site('angi.com'))), 'Niche');
    assert.equal(scorePage(item('k', { volume_used: 30 }), [], null, AREA, 5, { KEYWORD_PLAN_LABEL_STEADY: '50' }).demand_label, 'Niche');
  });

  test('outline: Google\'s questions first, then the page\'s question keywords', () => {
    const p = scorePage(item('roof repair cost'), [item('how much does roof repair cost')], signal('x', { questions: ['Is roof repair covered by insurance?'] }), AREA, 5, {});
    assert.deepEqual(p.outline, ['Is roof repair covered by insurance?', 'How much does roof repair cost?']);
  });
});

describe('page type by what the searcher wants (30 Dec 2026)', () => {
  const hireStage = { customer_search: true, reason: '', source: 'model', stage: 'bottom' } as unknown as FinderItem['relevance'];
  const stageOf = (stage: string) => ({ customer_search: true, reason: '', source: 'model', stage }) as unknown as FinderItem['relevance'];

  test('a hire search is a service page with or without the map', () => {
    const noMap = scorePage(item('plumber santa fe', { intent: 'commercial' }), [], signal('plumber santa fe'), AREA, 5, {});
    assert.equal(noMap.page_type, 'service');
    assert.equal(scorePage(item('water heater repair', { relevance: hireStage }), [], signal('w'), AREA, 5, {}).page_type, 'service', 'the bottom of the funnel is a hire search');
    assert.equal(scorePage(item('plumber near me', { intent: null as never }), [], null, AREA, 5, {}).page_type, 'service', 'near me, unchecked');
  });

  test('the map supports an unclear search, never a question, a comparison or the wider topic', () => {
    const map = (k: string) => signal(k, { has_local_pack: true });
    assert.equal(scorePage(item('drain cleaning'), [], map('drain cleaning'), AREA, 5, {}).page_type, 'service');
    assert.equal(scorePage(item('how to unclog a drain'), [], map('how'), AREA, 5, {}).page_type, 'wider_article');
    assert.equal(scorePage(item('how much does a plumber cost', { intent: 'commercial' }), [], map('how'), AREA, 5, {}).page_type, 'wider_article', 'a question is never a hire search');
    assert.equal(scorePage(item('tankless vs tank water heater', { relevance: stageOf('middle') }), [], map('t'), AREA, 5, {}).page_type, 'wider_article');
    assert.equal(scorePage(item('plumbing apprenticeship', { intent: 'commercial', relevance: stageOf('top') }), [], map('p'), AREA, 5, {}).page_type, 'wider_article');
    assert.equal(scorePage(item('pipe fittings', { intent: 'commercial' }), [], signal('p', { shopping_units: 2, has_local_pack: true }), AREA, 5, {}).page_type, 'skip', 'products still skip');
  });

  test('one intent weight: hire 1, weighing it up 0.5, learning 0.2; a way of working not offered is ranked last, not penalised', () => {
    assert.deepEqual(BUYING_STAGE_WEIGHT, { hire: 1, compare: 0.5, learn: 0.2 });
    assert.equal(buyingStage('service', 'bottom'), 'hire');
    assert.equal(buyingStage('wider_article', 'middle'), 'compare');
    assert.equal(buyingStage('local_article', undefined), 'compare');
    assert.equal(buyingStage('wider_article', 'top'), 'learn');
    const top = scorePage(item('dog training tips', { estimated_demand: 100, relevance: stageOf('top') }), [], signal('d'), AREA, 5, {});
    assert.equal(top.score_parts.intent, 0.2, 'one weight, not 0.2 × 0.15');
    const salon = { niche: 'Pet Services', business_type: 'Pet grooming', services: 'dog grooming', description: 'Salon.' };
    const mobile = scorePage(item('mobile dog grooming', { intent: 'commercial', estimated_demand: 100 }), [], signal('m', { has_local_pack: true }), AREA, 5, {}, salon);
    assert.deepEqual([mobile.score_parts.intent, mobile.score_parts.adjustments, mobile.score_parts.not_offered], [1, 1.2, ['mobile']]);
  });

  test('"Start here": 3–5 checked pages, by buying stage, then chance, then customer value; volume only breaks ties', () => {
    const page = (main_keyword: string, o: { type?: 'service' | 'local_article' | 'wider_article' | 'skip'; chance?: number; cv?: number; demand?: number; checked?: boolean; not_offered?: string[] }) => ({
      page_type: o.type ?? 'service', main_keyword, supporting: [], demand_label: 'Steady', demand: o.demand ?? 50, demand_measured: true, chance: o.chance ?? 0.5, score: 1,
      score_parts: { demand: 50, intent: 1, chance: o.chance ?? 0.5, customer_value: o.cv ?? 1, adjustments: 1, ...(o.not_offered ? { not_offered: o.not_offered } : {}) },
      outline: [], local_details: [], map_firms: [], ai_summary: false, checked: o.checked ?? true,
    }) as never;
    const pages = [
      page('article big', { type: 'wider_article', chance: 0.9, demand: 5000 }),
      page('service low chance', { chance: 0.3, demand: 900 }),
      page('service high chance', { chance: 0.7, demand: 40 }),
      page('service same, more searches', { chance: 0.7, demand: 60 }),
      page('service unchecked', { chance: 0.9, checked: false }),
      page('service not offered', { chance: 0.9, not_offered: ['mobile'] }),
      page('service nobody searches', { chance: 1, demand: 2 }),
      page('skipped', { type: 'skip', chance: 1 }),
      page('local article', { type: 'local_article', chance: 0.8 }),
    ];
    assert.deepEqual(startHere(pages), ['service same, more searches', 'service high chance', 'service low chance', 'local article', 'article big']);
    assert.deepEqual(startHere(pages.slice(5, 7)), ['service nobody searches'], 'too few: a page nobody searches fills the list; still never one not offered');
    assert.deepEqual(startHere([pages[4]]), [], 'never a page not checked on Google');
    assert.equal(START_HERE.max, 5);
  });
});

describe('town pages only with local proof (change 6, 30 Dec 2026)', () => {
  const apartChecks = async (k: string) => signal(k, { top: Array.from({ length: 10 }, (_, i) => site(`${k.replace(/\s+/g, '')}${i}.com`)) });
  const items = () => [
    item('roof repair tampa', { intent: 'commercial', estimated_demand: 300 }),
    item('roof repair', { intent: 'commercial', estimated_demand: 200 }),
    item('roof repair brandon', { intent: 'commercial', estimated_demand: 100 }),
    item('gutter cleaning brandon', { intent: 'commercial', estimated_demand: 50 }),
  ];

  test('without proof a town joins the page for the same need, whatever page one shows; a page only of such searches is held', async () => {
    const plan = await buildPlan(result(items()), { ...AREA, proof_towns: ['tampa'] }, { check: apartChecks, log: () => {} });
    const mains = plan.pages.map((p) => p.main_keyword);
    assert.ok(!mains.some((m) => /brandon/.test(m)), `no Brandon page: ${mains.join(', ')}`);
    assert.ok(plan.pages.some((p) => p.supporting.includes('roof repair brandon')), 'its search supports a page');
    assert.deepEqual(plan.town_pages_held, [{ keyword: 'gutter cleaning brandon', towns: ['brandon'] }]);
  });

  test('with proof (or with no town rule) the town keeps its own page', async () => {
    const proven = await buildPlan(result(items()), { ...AREA, proof_towns: ['tampa', 'brandon'] }, { check: apartChecks, log: () => {} });
    assert.ok(proven.pages.some((p) => p.main_keyword === 'roof repair brandon'));
    assert.deepEqual(proven.town_pages_held, []);
    const old = await buildPlan(result(items()), AREA, { check: apartChecks, log: () => {} });
    assert.ok(old.pages.some((p) => p.main_keyword === 'gutter cleaning brandon'));
  });

  test('the plan says how to get a town page', () => {
    const plan = { id: 1, status: 'ready', seed: 'roof repair', stats: { pages: 5, town_pages_held: [{ keyword: 'gutter cleaning brandon', towns: ['brandon'] }] } } as never;
    assert.match(planView(plan, []).note ?? '', /naming Brandon are covered by the pages below.*Proof in Business details/);
  });
});

describe('buildPlan', () => {
  const items = [
    item('roof repair tampa', { intent: 'commercial', estimated_demand: 300 }),
    item('roof repair cost', { estimated_demand: 200 }),
    item('how much does roof repair cost', { estimated_demand: 100 }),
    item('metal roof vs shingles', { estimated_demand: 80 }),
    item('roof inspection checklist', { estimated_demand: 20 }),
  ];
  const sameAs = (k: string) => signal(k, { top: Array.from({ length: 10 }, (_, i) => site(`s${i}.com`, { page: `s${i}.com/cost` })) });

  test('hire pages are saved first; checked keywords sharing results merge; the rest are placed', async () => {
    const checked: string[] = [];
    const progress: Array<{ stage: string; mains: string[] }> = [];
    const plan = await buildPlan(result(items.slice(0, 4), [item('roofer near me', { intent: 'transactional' })]), AREA, {
      check: async (k) => {
        checked.push(k);
        if (k === 'roof repair tampa') return signal(k, { has_local_pack: true, local_pack: [{ name: 'Bay Roofing', rating: 4.8, reviews: 210 }] });
        if (/cost/.test(k)) return sameAs(k);
        return signal(k);
      },
      place: async (_mains, leftovers) => ({ placement: new Map(leftovers.map((k) => [k, { page: 0 }])), cost_usd: 0.002 }),
      onProgress: (pages, stage) => void progress.push({ stage, mains: pages.map((p) => p.main_keyword) }),
      log: () => {},
    });
    assert.equal(checked[0], 'roof repair tampa', 'hire keywords are checked first');
    assert.deepEqual(progress[0], { stage: 'hire', mains: ['roof repair tampa'] });
    assert.equal(progress[1].stage, 'done');
    const cost = plan.pages.find((p) => p.main_keyword === 'roof repair cost')!;
    assert.deepEqual(cost.supporting, ['how much does roof repair cost']);
    const service = plan.pages.find((p) => p.main_keyword === 'roof repair tampa')!;
    assert.equal(service.page_type, 'service');
    assert.deepEqual(service.supporting, ['roofer near me'], 'near-me searches go to the service page');
    assert.deepEqual(service.map_firms, [{ name: 'Bay Roofing', rating: 4.8, reviews: 210 }]);
    assert.equal(plan.grouping, 'model');
    assert.equal(plan.ai_cost_usd, 0.002);
  });

  test('a long list: the model places the first PLAN_DEFAULTS.modelPlaced leftovers in batches; the tail joins pages by words, never a page of its own', async () => {
    const tail = Array.from({ length: PLAN_DEFAULTS.modelPlaced + 50 }, (_, i) => item(i % 2 ? `roof repair tampa option ${i}` : `gutter idea ${i}`));
    const sentToModel: string[][] = [];
    const plan = await buildPlan(result([item('roof repair tampa', { intent: 'commercial' }), ...tail]), AREA, {
      check: async (k) => (k === 'roof repair tampa' ? signal(k, { has_local_pack: true }) : signal(k, { top: [site(`${k.replace(/\s+/g, '')}.com`)] })),
      place: async (_mains, leftovers) => {
        sentToModel.push(leftovers);
        return { placement: new Map(), cost_usd: 0.002 };
      },
      log: () => {},
    });
    assert.equal(sentToModel.length, Math.ceil(PLAN_DEFAULTS.modelPlaced / PLAN_DEFAULTS.placeBatch));
    assert.ok(sentToModel.every((b) => b.length <= PLAN_DEFAULTS.placeBatch), 'each grouping call is a bounded batch');
    assert.equal(sentToModel.flat().length, PLAN_DEFAULTS.modelPlaced);
    const service = plan.pages.find((p) => p.main_keyword === 'roof repair tampa')!;
    const lastTail = tail[tail.length - 1].keyword;
    assert.ok(/roof repair tampa option/.test(lastTail));
    assert.ok(plan.pages.length <= PLAN_DEFAULTS.maxPages);
    // "roof repair tampa option N" has every word of the service page: left unplaced by the model, or past its share, it joins it.
    assert.ok(service.supporting.length > 0);
    assert.ok(service.supporting.every((k) => /^roof repair tampa option/.test(k)), `on the service page: ${service.supporting.join(', ')}`);
    const pastModel = new Set(tail.slice(PLAN_DEFAULTS.modelPlaced).map((i) => i.keyword));
    assert.ok(!plan.pages.some((p) => pastModel.has(p.main_keyword)), 'past the model share, never a page of its own');
    assert.ok(!plan.pages.some((p) => p.main_keyword === lastTail), 'a tail keyword never becomes a page of its own');
  });

  test('the model failing falls back to words; a failed check judges the page from its keywords', async () => {
    const logs: string[] = [];
    const plan = await buildPlan(result(items), AREA, {
      check: async (k) => {
        if (k === 'metal roof vs shingles') throw new Error('serp down');
        return signal(k);
      },
      place: async () => { throw new Error('model down'); },
      log: (l) => logs.push(l),
    });
    assert.equal(plan.grouping, 'words');
    assert.equal(plan.check_failures, 1);
    const metal = plan.pages.find((p) => p.main_keyword === 'metal roof vs shingles');
    assert.equal(metal?.checked, false);
    assert.ok(logs.some((l) => /grouping by words/.test(l)));
  });

  test("searches naming a firm in this area's map are left out of every page, and recorded", async () => {
    const law: PlanArea = { ...AREA, label: 'Tampa, Florida' };
    const plan = await buildPlan(
      result([
        item('car accident lawyer tampa', { intent: 'commercial' }),
        item('morgan and morgan reviews', { intent: 'commercial' }),
        item('dog bite lawyer', { intent: 'commercial' }),
        item('has morgan and morgan ever lost a case'),
      ]),
      law,
      {
        check: async (k) => signal(k, { has_local_pack: true, local_pack: [{ name: 'Morgan & Morgan', rating: 4.6, reviews: 9000 }, { name: 'Top Dog Law', rating: 4.9, reviews: 800 }] }),
        place: async (_m, leftovers) => ({ placement: new Map(leftovers.map((k) => [k, { page: 0 }])), cost_usd: 0 }),
        log: () => {},
      },
      new Set(['accident', 'lawyer', 'legal', 'personal', 'injury']),
    );
    const keywords = plan.pages.flatMap((p) => [p.main_keyword, ...p.supporting]);
    assert.ok(!keywords.some((k) => /morgan/.test(k)), 'no page or supporting search names Morgan & Morgan');
    assert.ok(keywords.includes('dog bite lawyer'), 'a customer search sharing a word with "Top Dog Law" stays');
    assert.ok(keywords.includes('car accident lawyer tampa'));
    assert.deepEqual(plan.competitor_drops.map((d) => d.keyword).sort(), ['has morgan and morgan ever lost a case', 'morgan and morgan reviews']);
    assert.ok(plan.competitor_drops.every((d) => d.firm === 'morgan and morgan'));
  });

  test('one grouping batch failing groups only that batch by words; the others keep the model', async () => {
    const many = Array.from({ length: PLAN_DEFAULTS.placeBatch * 2 }, (_, i) => item(`gutter idea ${i}`));
    const logs: string[] = [];
    let calls = 0;
    const plan = await buildPlan(result([item('roof repair tampa', { intent: 'commercial' }), ...many]), AREA, {
      check: async (k) => signal(k, { top: [site(`${k.replace(/\s+/g, '')}.com`)] }),
      place: async (_m, leftovers) => {
        calls += 1;
        if (calls === 1) throw new Error('model down');
        return { placement: new Map(leftovers.map((k) => [k, { topic: 'Gutters' }])), cost_usd: 0.001 };
      },
      log: (l) => logs.push(l),
    });
    assert.equal(calls, 2);
    assert.equal(plan.grouping, 'model');
    assert.ok(logs.some((l) => /failed for keywords 1–/.test(l)));
  });

  test("ways of working the business never mentions: one page each, after every service it offers", async () => {
    const salon = { niche: 'Pet Services', business_type: 'Pet grooming', services: 'dog grooming', description: 'Salon by appointment.' };
    const plan = await buildPlan(
      result([
        item('mobile dog grooming', { intent: 'commercial', estimated_demand: 900 }),
        item('mobile pet grooming', { intent: 'commercial', estimated_demand: 500 }),
        item('door to door dog grooming', { intent: 'commercial', estimated_demand: 300 }),
        item('in home dog grooming', { intent: 'commercial', estimated_demand: 200 }),
        item('dog grooming', { intent: 'commercial', estimated_demand: 100 }),
        item('cat grooming', { intent: 'commercial', estimated_demand: 50 }),
      ]),
      AREA,
      { check: async (k) => signal(k, { has_local_pack: true, top: Array.from({ length: 10 }, (_, i) => site(`f${i}.com`, { page: `f${i}.com/${k.replace(/\s+/g, '-')}` })) }), business: salon, log: () => {} },
    );
    const mains = plan.pages.map((p) => p.main_keyword);
    const mobile = plan.pages.filter((p) => /mobile/.test(p.main_keyword));
    assert.equal(mobile.length, 1, `one mobile page: ${mains.join(', ')}`);
    assert.equal(mains[mains.length - 1], mobile[0].main_keyword, 'after the services the salon offers');
    assert.deepEqual(mobile[0].score_parts.not_offered, ['mobile']);
    assert.ok(mobile[0].supporting.some((k) => /mobile/.test(k)));
    // Coming to the customer's home is the same need as mobile: on that page, not one of its own.
    assert.ok(!mains.some((m) => /door to door|in home/.test(m)), `no page of its own: ${mains.join(', ')}`);
    assert.ok(mobile[0].supporting.includes('door to door dog grooming') && mobile[0].supporting.includes('in home dog grooming'));
  });

  test('a red keyword near the top is never a main, and does not break the merge', async () => {
    const plan = await buildPlan(
      result([
        item('roof repair', { is_seed: true, intent: 'commercial' }),
        item('roof repair okc', { intent: 'commercial', light: 'red' }),
        // enough other topics that the check loop runs (and merges) after the first checks
        ...['gutter cleaning', 'skylight install', 'attic fan', 'chimney flashing', 'fascia boards', 'soffit vents', 'ridge vent', 'roof coating',
          'storm damage', 'hail inspection', 'tile roofing', 'metal roofing', 'flat roof', 'shingle colors', 'roof warranty', 'insulation', 'siding', 'windows']
          .map((k) => item(k, { intent: 'commercial' })),
      ]),
      AREA,
      { check: async (k) => signal(k), log: () => {} },
    );
    const all = plan.pages.flatMap((p) => [p.main_keyword, ...p.supporting]);
    assert.ok(!all.includes('roof repair okc'));
    assert.equal(plan.pages[0].main_keyword, 'roof repair');
  });

  test('the seed is the main of the page it is on', async () => {
    const plan = await buildPlan(
      result([item('groomer', { intent: 'commercial' }), item('pet grooming', { intent: 'commercial', is_seed: true })]),
      AREA,
      { check: async (k) => signal(k, { has_local_pack: true, top: Array.from({ length: 10 }, (_, i) => site(`s${i}.com`, { page: `s${i}.com/same` })) }), log: () => {} },
      new Set(['pet', 'grooming']),
    );
    assert.equal(plan.pages.length, 1);
    assert.equal(plan.pages[0].main_keyword, 'pet grooming');
    assert.deepEqual(plan.pages[0].supporting, ['groomer']);
  });

  test('a widened search: the page is built around the searched wording, the unsearched seed supports it', async () => {
    const same = { has_local_pack: true, top: Array.from({ length: 10 }, (_, i) => site(`s${i}.com`, { page: `s${i}.com/same` })) };
    const items = () => [
      item('college admissions consulting', { intent: 'commercial', is_seed: true, national_volume: null, local_volume: null, volume_used: null, estimated_demand: null }),
      item('college admissions counselor', { intent: 'commercial', national_volume: 1900, volume_used: 40, estimated_demand: 40 }),
    ];
    const widened = await buildPlan({ ...result(items()), widened: { usable_before: 1, phrases: ['college admissions counselor'], added: 1, cost_usd: 0.1 } }, AREA, { check: async (k) => signal(k, same), log: () => {} });
    assert.equal(widened.pages.length, 1);
    assert.equal(widened.pages[0].main_keyword, 'college admissions counselor');
    assert.deepEqual(widened.pages[0].supporting, ['college admissions consulting']);
    // Not widened: the seed stays the main, as before, whatever its figures.
    const plain = await buildPlan(result(items()), AREA, { check: async (k) => signal(k, same), log: () => {} });
    assert.equal(plain.pages[0].main_keyword, 'college admissions consulting');
  });

  test('the funnel: a stage weights the score; a top-of-funnel page is an article, after the business\'s own pages', async () => {
    const at = (stage: 'bottom' | 'middle' | 'top') => ({ customer_search: true, reason: '', source: 'model', stage });
    const map = signal('x', { has_local_pack: true });
    const bottom = scorePage(item('yoga classes', { relevance: at('bottom') }), [], map, AREA, 5, {});
    const middle = scorePage(item('yoga classes', { relevance: at('middle') }), [], map, AREA, 5, {});
    const top = scorePage(item('gyms', { relevance: at('top') }), [], map, AREA, 5, {});
    assert.equal(bottom.score_parts.funnel_stage, 'bottom');
    assert.equal(middle.page_type, 'wider_article', 'weighing it up: an article, map or not');
    assert.equal(middle.score, Number((bottom.score * BUYING_STAGE_WEIGHT.compare).toFixed(4)));
    assert.equal(top.page_type, 'wider_article', 'a gym page for a yoga studio is never a service page');
    assert.equal(scorePage(item('yoga classes'), [], map, AREA, 5, {}).score_parts.funnel_stage, undefined, 'a keep/drop verdict: no stage, score as before');
    // Unchecked: "ready to hire" counts as hire intent.
    assert.equal(scorePage(item('admissions counselor', { relevance: at('bottom') }), [], null, AREA, 5, {}).page_type, 'service');

    // Many more searches never lift a top-of-funnel page over the business's own.
    const plan = await buildPlan(result([
      item('yoga classes tampa', { intent: 'commercial', estimated_demand: 50, relevance: at('bottom') }),
      item('gyms near tampa', { intent: 'commercial', estimated_demand: 100000, relevance: at('top') }),
      item('how to start yoga', { estimated_demand: 40, relevance: at('middle') }),
    ]), AREA, { check: async (k) => signal(k, { has_local_pack: /tampa/.test(k), top: [site(`${k.replace(/\s+/g, '')}.com`)] }), log: () => {} });
    const mains = plan.pages.map((p) => p.main_keyword);
    assert.ok(mains.includes('gyms near tampa'), 'kept: a funnel, not a filter');
    assert.equal(mains[mains.length - 1], 'gyms near tampa');
  });

  test('articles are kept when service pages would fill the plan', async () => {
    const services = Array.from({ length: PLAN_DEFAULTS.maxPages + 5 }, (_, i) => item(`roof service ${i}`, { intent: 'commercial', estimated_demand: 500 }));
    const questions = Array.from({ length: 8 }, (_, i) => item(`how to fix roof problem ${i}`, { estimated_demand: 10 }));
    const plan = await buildPlan(result([...services, ...questions]), AREA, {
      check: async (k) => signal(k, { has_local_pack: /service/.test(k), top: [site(`${k.replace(/\s+/g, '')}.com`)] }),
      log: () => {},
    });
    assert.equal(plan.pages.length, PLAN_DEFAULTS.maxPages);
    const articles = plan.pages.filter((p) => p.page_type !== 'service').length;
    assert.equal(articles, PLAN_DEFAULTS.minArticles);
  });

  test('product-carousel pages are left out', async () => {
    const plan = await buildPlan(result([item('roof shingles for sale', { intent: 'transactional' })]), AREA, { check: async (k) => signal(k, { shopping_units: 3 }), log: () => {} });
    assert.equal(plan.pages.length, 0);
  });
});

describe('the background run', () => {
  const base = { area: AREA, log: () => {} };
  const store = () => createMemoryPlanStore();
  const NEW = { user_id: 7, website_id: 3, seed: 'roof repair', country_iso: 'us', service_area: {}, area_label: 'Tampa', business: null, credits_charged: 14, rank_location_code: 1015214 };

  test('ready: pages saved, costs added up (DataForSEO + checks; Labs relevance + grouping)', async () => {
    const s = store();
    const id = await s.create(NEW);
    let refunds = 0;
    await runPlan(id, {
      ...base, store: s,
      discover: async () => result([item('roof repair tampa', { intent: 'commercial' })]),
      check: async (k) => signal(k, { has_local_pack: true }),
      checkSpent: () => 0.0035,
      charge: { user_id: 7, website_id: 3, amount: 14, refund: async () => { refunds++; } },
    });
    const got = (await s.get(id, { website_id: 3 }))!;
    assert.equal(got.plan.status, 'ready');
    assert.equal(got.plan.dataforseo_cost_usd, 0.2035);
    assert.equal(got.items.length, 1);
    assert.equal(refunds, 0);
  });

  test('no page worth writing, or a failure: failed with a plain message, credits back', async () => {
    for (const [discover, msg] of [
      [async () => result([]), NO_PAGES_MESSAGE],
      [async () => { throw new Error('labs down'); }, FAILED_MESSAGE],
    ] as const) {
      const s = store();
      const id = await s.create(NEW);
      let refunds = 0;
      await runPlan(id, { ...base, store: s, discover, check: async (k) => signal(k), charge: { user_id: 7, website_id: 3, amount: 14, refund: async () => { refunds++; } } });
      const got = (await s.get(id, { website_id: 3 }))!;
      assert.equal(got.plan.status, 'failed');
      assert.equal(got.plan.error, msg);
      assert.equal(refunds, 1);
      assert.equal(got.plan.credits_refunded, true);
    }
  });

  test('a plan a restart interrupted: failed and refunded once', async () => {
    let t = 0;
    const s = createMemoryPlanStore(() => new Date(t));
    const id = await s.create(NEW);
    t = 30 * 60_000;
    let refunds = 0;
    assert.equal(await sweepStalePlans(s, async () => { refunds++; }, () => {}), 1);
    assert.equal(await sweepStalePlans(s, async () => { refunds++; }, () => {}), 0);
    assert.equal(refunds, 1);
    assert.equal((await s.get(id, {}))!.plan.status, 'failed');
  });

  test('what a user sees has no numbers: no volume, score, chance or cost', async () => {
    const s = store();
    const id = await s.create(NEW);
    await s.saveItems(id, [scorePage(item('roof repair tampa', { intent: 'commercial', estimated_demand: 300 }), [], signal('x', { has_local_pack: true }), AREA, 5, {})]);
    const got = (await s.get(id, {}))!;
    const json = JSON.stringify(planView(got.plan, got.items));
    assert.doesNotMatch(json, /"(demand|score|score_parts|chance|volume|cost_usd|dataforseo_cost_usd)"/);
    assert.match(json, /"page_label":"Service page"/);
    assert.match(json, /"demand_label":"Proven"/);
  });
});

describe('the plan store (memory)', () => {
  test('a later stage keeps a page\'s id and status; items link to their article and their rank target', async () => {
    const s = createMemoryPlanStore();
    const id = await s.create({ user_id: 7, website_id: 3, seed: 's', country_iso: 'us', service_area: {}, area_label: null, business: null, credits_charged: 0, rank_location_code: null });
    const pg = scorePage(item('a'), [], null, AREA, 5, {});
    await s.saveItems(id, [pg]);
    const first = (await s.get(id, {}))!.items[0];
    await s.saveItems(id, [scorePage(item('b'), [], null, AREA, 5, {}), pg]);
    const again = (await s.get(id, {}))!.items;
    assert.equal(again.find((i) => i.main_keyword === 'a')!.id, first.id);
    assert.equal(await s.linkGeneration(first.id, 99, 5), false, 'another user cannot link it');
    assert.equal(await s.linkGeneration(first.id, 7, 5), true);
    assert.equal((await s.get(id, {}))!.items.find((i) => i.id === first.id)!.status, 'generated');
    assert.equal(await s.setItemStatus(first.id, { website_id: 4 }, 'dismissed'), false, 'another site cannot change it');
    const pub = await s.markPublished(first.id, { website_id: 3 }, 'https://x.com/a', 12);
    assert.equal(pub?.rank_target_id, 12);
    const list = await s.list({ user_id: 7 });
    assert.deepEqual([list[0].items, list[0].generated, list[0].published], [2, 1, 1]);
  });
});

describe('the cached page-one check', () => {
  test('mobile, from the coordinates; a second ask is free; a coordinate failure asks by location', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const serp = {
      check: async (p: Record<string, unknown>) => {
        calls.push(p);
        if (p.location_coordinate && p.keyword === 'b') throw new Error('bad coordinate');
        return { signal: signal(String(p.keyword)), cost_usd: 0.0035 };
      },
    };
    const c = createCachedCheck({ serp: serp as never, cache: createMemorySerpCache(), log: () => {} }, { location_code: 1015214, location_coordinate: '27.9,-82.4,10000' });
    await c.check('a');
    await c.check('a');
    await c.check('b');
    assert.equal(c.hits(), 1);
    assert.equal(calls[0].device, 'mobile');
    assert.equal(calls[0].location_coordinate, '27.9,-82.4,10000');
    assert.equal(calls[2].location_coordinate, undefined);
    assert.equal(calls[2].location_code, 1015214);
    assert.equal(c.spent(), 0.007);
  });
});

describe('the Target town preselected for "Write this page" (31 Dec 2026)', () => {
  const area = { kind: 'towns', towns: ['Portland, OR', 'Beaverton, OR', 'Hillsboro, OR'], states: [] };
  test('the town the main keyword names, as the area lists it', () => {
    assert.deepEqual(postTown(area, { main_keyword: 'water heater replacement beaverton', page_type: 'service' }), { town: 'Beaverton, OR', not_about_location: false });
    assert.deepEqual(postTown(area, { main_keyword: 'hillsboro oregon tankless water heater', page_type: 'local_article' }), { town: 'Hillsboro, OR', not_about_location: false });
  });
  test('no town named: the business city; a wider article: not about a location', () => {
    assert.deepEqual(postTown(area, { main_keyword: 'water heater replacement', page_type: 'service' }), { town: 'Portland, OR', not_about_location: false });
    assert.deepEqual(postTown(area, { main_keyword: 'how long does a water heater last', page_type: 'wider_article' }), { town: null, not_about_location: true });
  });
  test('a town outside the list, or no towns area: the user chooses', () => {
    assert.deepEqual(postTown(area, { main_keyword: 'water heater replacement gresham', page_type: 'service' }), { town: null, not_about_location: false });
    assert.deepEqual(postTown({ kind: 'nationwide', towns: ['Portland, OR'], states: [] }, { main_keyword: 'water heater replacement', page_type: 'service' }), { town: null, not_about_location: false });
    assert.deepEqual(postTown(null, { main_keyword: 'x', page_type: 'service' }), { town: null, not_about_location: false });
  });
});

describe('matchArticles (31 Dec 2026)', () => {
  test('for the page by its id or its linked generation; for the keyword anywhere on the site; newest first, at most 5', async () => {
    const { matchArticles, ARTICLES_PER_PAGE } = await import('./keyword-plan-articles.js');
    const g = (id: number, p: Record<string, unknown> | string | null) => ({ id, created_at: `2026-12-${String(10 + id).padStart(2, '0')}`, parameters: typeof p === 'string' || p === null ? p : JSON.stringify(p) });
    const items = [
      { id: 1, main_keyword: 'water heater replacement', generation_id: 50 },
      { id: 2, main_keyword: 'gas water heater', generation_id: null },
    ];
    const m = matchArticles(items, [
      g(9, { seed_keyword: 'Water Heater  Replacement', title: 'Typed by hand' }),
      g(8, { seed_keyword: 'anything', title: 'From the page', plan_item_id: 2 }),
      g(50, { seed_keyword: 'old wording', title: 'Linked before ids were saved' }),
      g(7, 'not json'),
      g(6, null),
    ]);
    assert.deepEqual(m.get(1)?.map((a) => [a.generation_id, a.for_page]), [[9, false], [50, true]]);
    assert.deepEqual(m.get(2)?.map((a) => [a.title, a.for_page]), [['From the page', true]]);
    const many = matchArticles([items[1]], Array.from({ length: 9 }, (_, i) => g(i + 1, { seed_keyword: 'gas water heater' })));
    assert.equal(many.get(2)?.length, ARTICLES_PER_PAGE);
    assert.equal(matchArticles(items, []).size, 0);
  });
});


describe('an empty plan says why', () => {
  test('most searches turned down by relevance: the Business details do not describe the service', () => {
    const turned = Array.from({ length: 30 }, () => ({ dropped_by: 'relevance' }));
    const m = noPagesMessage('pet grooming', { niche: 'Fitness/Personal Training/Yoga', business_type: 'local_service' }, [...turned, { dropped_by: 'firm_name' }]);
    assert.match(m, /None of the searches for "pet grooming" fit the business in your Business details \(Fitness\/Personal Training\/Yoga\)/);
    assert.match(m, /Your credits were returned\.$/);
    assert.equal(planErrorCode(m), 'BUSINESS_MISMATCH');
    assert.equal(planErrorCode(NO_PAGES_MESSAGE), null);
  });
  test('otherwise the plain message', () => {
    assert.equal(noPagesMessage('x', null, [{ dropped_by: 'relevance' }]), NO_PAGES_MESSAGE);
    assert.equal(noPagesMessage('x', null, Array.from({ length: 30 }, () => ({ dropped_by: 'other_place' }))), NO_PAGES_MESSAGE);
  });
});
