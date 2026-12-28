/**
 * Widening a seed that leads nowhere (keyword plans, 28 Dec 2026). What is protected:
 *  1. Nothing changes for a search that already has keywords, or for a caller that did not ask
 *     (the plugin and admin Finders): not one extra paid call.
 *  2. Everything the widening finds goes through the same place, firm-name and relevance checks:
 *     no new way in for another town, a firm, or an off-topic search.
 *  3. A proposed wording is used only when it has real search figures.
 *  4. A widening step that fails leaves the search as it was.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createKeywordFinderService, FINDER_DEFAULTS, seedParts, servicePhrases } from './keyword-finder.service.js';
import type { DataForSeoClient } from './dataforseo.client.js';
import { readWordingsAnswer, WORDINGS_MAX } from './keyword-wordings.js';
import { planNote, SHORT_PLAN_PAGES } from './keyword-plan.runner.js';

const US = 2840;
const AUSTIN = 1026201;

type Fig = { volume: number | null; intent?: string | null };
const item = (keyword: string, f: Fig) => ({ keyword, keyword_info: { search_volume: f.volume }, keyword_properties: { keyword_difficulty: 10 }, search_intent_info: { main_intent: f.intent ?? 'commercial' } });
const ok = (result: unknown[], cost: number) => ({ result, cost, latencyMs: 1, taskId: 't', attempts: 1 }) as never;

interface Calls { overview: string[][]; related: number; suggestions: string[]; ideas: string[][]; wordings: number; relevance: string[][] }

function setup(opts: {
  related: string[];
  figures: Record<string, Fig>;
  suggestions?: string[];
  ideas?: (seeds: string[]) => string[];
  wordings?: string[] | 'fail';
  failIdeasWiden?: boolean;
  failSuggestions?: boolean;
  dropByRelevance?: RegExp;
}) {
  const calls: Calls = { overview: [], related: 0, suggestions: [], ideas: [], wordings: 0, relevance: [] };
  const fig = (k: string) => opts.figures[k];
  const labs: DataForSeoClient = {
    async keywordOverview(p) {
      calls.overview.push(p.keywords);
      return ok([{ items: p.keywords.filter((k) => fig(k)).map((k) => item(k, fig(k))) }], 0.01);
    },
    async relatedKeywords() {
      calls.related += 1;
      return ok([{ items: opts.related.map((k) => ({ keyword_data: item(k, fig(k) ?? { volume: 100 }) })) }], 0.0156);
    },
    async searchIntent() {
      return ok([], 0);
    },
    async keywordSuggestions(p) {
      calls.suggestions.push(p.keyword);
      if (opts.failSuggestions) throw new Error('suggestions down');
      return ok([{ items: (opts.suggestions ?? []).map((k) => item(k, fig(k) ?? { volume: null })) }], 0.0144);
    },
  };
  const ideas = {
    async adsKeywordsForKeywords(p: { keywords: string[] }) {
      calls.ideas.push(p.keywords);
      // Step 4 asks from the seed alone; a widening call starts from other phrases.
      const widening = !(p.keywords.length === 1 && p.keywords[0] === SEED);
      if (widening && opts.failIdeasWiden) throw new Error('rate limited');
      const out = opts.ideas && widening ? opts.ideas(p.keywords) : [];
      return ok(out.map((k) => ({ keyword: k, search_volume: fig(k)?.volume ?? 50 })), 0.09);
    },
  };
  const wordings = async () => {
    calls.wordings += 1;
    if (opts.wordings === 'fail') throw new Error('model down');
    return { phrases: opts.wordings ?? [], cost_usd: 0.001 };
  };
  const relevance = async (keywords: string[]) => {
    calls.relevance.push(keywords);
    return {
      ran: true,
      verdicts: new Map(keywords.map((k) => [k, { keyword: k, customer_search: !(opts.dropByRelevance?.test(k)), reason: 'r', source: 'model' }])) as never,
      prompt_version: 'p', cost_usd: 0.002, model_calls: 1, cached: 0, unchecked: 0,
    };
  };
  const finder = createKeywordFinderService({ labs, ideas, wordings, relevance, log: () => {} });
  return { finder, calls };
}

const SEED = 'college admissions consulting';
const BUSINESS = { niche: 'Education / Tutoring / Test Prep', business_type: 'Educational Consultant', services: 'college list building, application essay help, interview preparation' };
const AREA = { kind: 'towns' as const, towns: ['Austin, Texas'], states: ['TX'] };
const params = (over: Record<string, unknown> = {}) => ({
  seed: 'college admissions consulting', country_iso: 'us', country_location_code: US, google_ideas: { location_code: AUSTIN },
  place_filter: AREA, business: BUSINESS, large: true, limit: 1000, widen_thin_seed: true, ...over,
});

describe('widening a seed that leads nowhere', () => {
  test('a search with enough keywords is never widened: no extra call of any kind', async () => {
    const related = Array.from({ length: FINDER_DEFAULTS.widenBelow + 5 }, (_, i) => `water heater topic ${i}`);
    const { finder, calls } = setup({ related, figures: {} });
    const r = await finder.discover(params({ seed: 'water heater replacement' }) as never);
    assert.equal(r.widened, null);
    assert.equal(calls.suggestions.length, 0);
    assert.equal(calls.wordings, 0);
    assert.equal(calls.ideas.length, 1, "only step 4's own call");
    assert.equal(calls.overview.length, 1, "only the seed's own lookup");
    assert.ok(!r.items.some((i) => i.widened));
  });

  test('a caller that did not ask (the Finders) is never widened, however thin: same calls, no new field', async () => {
    const { finder, calls } = setup({ related: [], figures: {}, wordings: ['college admissions counselor'] });
    const r = await finder.discover(params({ widen_thin_seed: undefined }) as never);
    assert.ok(!('widened' in r));
    assert.equal(calls.suggestions.length + calls.wordings, 0);
    assert.equal(calls.ideas.length, 1);
    assert.equal(r.items.length, 1, 'the seed alone, as before');
  });

  test('a thin seed: services and searched wordings start Google ideas; everything found passes the usual checks', async () => {
    const { finder, calls } = setup({
      related: [],
      figures: {
        'college admissions counselor': { volume: 1900 },
        'college consultant': { volume: null }, // proposed, but nobody searches it: not used
        'application essay help': { volume: 1900 },
        'personal statement help': { volume: 320 },
        'college counselor dallas': { volume: 90 },
        'veritas prep': { volume: 900, intent: 'navigational' },
        'google interview preparation': { volume: 140 },
        'college admissions consulting reviews': { volume: 40 },
      },
      wordings: ['college admissions counselor', 'college consultant', 'college counselor dallas'],
      ideas: () => ['personal statement help', 'college counselor dallas', 'veritas prep', 'google interview preparation'],
      suggestions: ['college admissions consulting reviews', 'college admissions consulting nyc'],
      dropByRelevance: /google interview/,
    });
    const r = await finder.discover(params() as never);
    assert.ok(r.widened);
    // Starting phrases: the services as written, and only the proposed wording people search. One
    // nobody searches, and one naming another town, are never searched from.
    assert.deepEqual(r.widened!.phrases, ['college list building', 'application essay help', 'interview preparation', 'college admissions counselor']);
    assert.deepEqual(calls.ideas[1], r.widened!.phrases);
    assert.equal(calls.wordings, 1);
    // Searches containing the seed, and its shorter parts (a plain lookup, the same every run).
    assert.deepEqual(calls.suggestions, ['college admissions consulting', 'college admissions', 'admissions consulting']);
    const kept = r.items.map((i) => i.keyword);
    for (const k of ['college admissions counselor', 'application essay help', 'personal statement help', 'college admissions consulting reviews']) assert.ok(kept.includes(k), k);
    // Another town, a firm, and an off-topic search are dropped by the usual checks, and the admin sees why.
    const why = new Map(r.excluded.map((e) => [e.keyword, e.dropped_by]));
    assert.equal(why.get('college counselor dallas'), 'other_place');
    assert.equal(why.get('college admissions consulting nyc'), 'other_place');
    assert.equal(why.get('veritas prep'), 'firm_name');
    assert.equal(why.get('google interview preparation'), 'relevance');
    assert.ok(!kept.includes('college consultant'), 'a wording with no figures does not join');
    // The relevance check judged the widened keywords (they are never let through unchecked).
    assert.ok(calls.relevance[0].includes('personal statement help'));
    assert.ok(r.items.filter((i) => i.keyword !== 'college admissions consulting').every((i) => i.widened));
    assert.ok(!r.items.find((i) => i.is_seed)!.widened);
    assert.ok(r.widened!.cost_usd > 0 && r.cost_usd >= r.widened!.cost_usd);
  });

  test('without services, the searched wordings alone start the ideas', async () => {
    const { finder } = setup({
      related: [],
      figures: { 'college admissions counselor': { volume: 1900 }, 'college essay coach': { volume: 210 } },
      wordings: ['college admissions counselor'],
      ideas: () => ['college essay coach'],
    });
    const r = await finder.discover(params({ business: { niche: BUSINESS.niche, business_type: BUSINESS.business_type } }) as never);
    assert.deepEqual(r.widened!.phrases, ['college admissions counselor']);
    assert.ok(r.items.some((i) => i.keyword === 'college essay coach'));
  });

  test('when the wordings step fails, the services as written still start the ideas', async () => {
    const { finder, calls } = setup({
      related: [],
      figures: { 'application essay help': { volume: 1900 }, 'college essay coach': { volume: 210 } },
      wordings: 'fail',
      ideas: () => ['college essay coach'],
    });
    const r = await finder.discover(params() as never);
    assert.deepEqual(r.widened!.phrases, ['college list building', 'application essay help', 'interview preparation']);
    assert.deepEqual(calls.ideas[1], r.widened!.phrases);
    assert.ok(r.items.some((i) => i.keyword === 'college essay coach'));
    assert.ok(r.items.some((i) => i.keyword === 'application essay help'), 'a searched service joins the list');
  });

  test('every widening step failing leaves the search as it was, and it still answers', async () => {
    const { finder } = setup({ related: [], figures: {}, wordings: 'fail', failIdeasWiden: true, failSuggestions: true });
    const r = await finder.discover(params() as never);
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0].keyword, 'college admissions consulting');
    assert.equal(r.widened!.added, 0);
  });

  test('the widening joins at most widenMax keywords, most searched first', async () => {
    const many = Array.from({ length: FINDER_DEFAULTS.widenMax + 40 }, (_, i) => `essay help topic ${i}`);
    const figures: Record<string, Fig> = { 'application essay help': { volume: 1900 } };
    many.forEach((k, i) => (figures[k] = { volume: 1000 - i }));
    const { finder } = setup({ related: [], figures, ideas: () => many });
    const r = await finder.discover(params({ business: { ...BUSINESS, services: 'application essay help' } }) as never);
    assert.ok(r.widened!.added <= FINDER_DEFAULTS.widenMax);
    assert.ok(r.items.some((i) => i.keyword === 'essay help topic 0'));
    assert.ok(!r.items.some((i) => i.keyword === `essay help topic ${many.length - 1}`));
  });
});

describe('pieces', () => {
  test('the shorter parts of a seed', () => {
    assert.deepEqual(seedParts('College Admissions Consulting'), ['college admissions', 'admissions consulting']);
    assert.deepEqual(seedParts('tile roof underlayment replacement'), ['tile roof underlayment', 'roof underlayment replacement']);
    assert.deepEqual(seedParts('pet grooming'), []);
  });

  test('services as phrases', () => {
    assert.deepEqual(servicePhrases('college list building, application essay help; Interview Preparation\nab'), ['college list building', 'application essay help', 'interview preparation']);
    assert.deepEqual(servicePhrases(undefined), []);
  });

  test('wordings: lower case, not the seed, no near me, at most WORDINGS_MAX, a second JSON object read too', () => {
    const text = '{"phrases": ["College Admissions Counselor", "college admissions consulting", "college consultant near me"]}\n{"phrases": ["a", "b c", "d e", "f g", "h i", "j k", "l m", "n o", "p q"]}';
    const got = readWordingsAnswer(text, 'college admissions consulting');
    assert.equal(got.length, WORDINGS_MAX);
    assert.deepEqual(got.slice(0, 3), ['college admissions counselor', 'a', 'b c']);
  });

  test('the plan note: widened, short, both, or nothing', () => {
    const base = { status: 'ready' as const, seed: 'college admissions consulting' };
    assert.equal(planNote({ ...base, stats: { pages: 12 } }), null);
    assert.match(planNote({ ...base, stats: { pages: 12, widened: { phrases: ['college admissions counselor'] } } })!, /Few people search "college admissions consulting".*"college admissions counselor"/);
    assert.match(planNote({ ...base, stats: { pages: 1 } })!, /little search data.*\(1 page\)/);
    assert.equal(SHORT_PLAN_PAGES, 3);
    assert.equal(planNote({ ...base, status: 'running' as never, stats: { pages: 1 } }), null);
  });
});
