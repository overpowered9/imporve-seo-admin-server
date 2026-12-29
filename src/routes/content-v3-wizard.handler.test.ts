import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, fakePluginAuth, PLUGIN_HEADERS, type TestApp } from '../test/helpers/http-app.js';
import { createContentV3WizardRouter, MAX_LIST_ITEMS, addCost } from './content-v3-wizard.handler.js';
import { createMemoryContentV3Store } from '../services/content-v3/store.js';
import { StepFailedError } from '../services/content-v3-steps/attempts.js';
import type { TitleStepInput, TitleStepResult } from '../services/content-v3-steps/title.step.js';
import { staticLocationIndexProvider } from '../services/search-data/locations.js';
import { buildLocationIndex } from '../services/search-data/towns.js';
import type { CachedSearchData } from '../services/search-data/search-data.default.js';

const KEY = 'iseo_tk_0123456789abcdef0123456789abcdef';
const ON = { CONTENT_V3_ENABLED: 'true' };
const INDEX = buildLocationIndex([
  { location_code: 1, location_name: 'Espanola,New Mexico,United States', country_iso_code: 'US', location_type: 'City' },
  { location_code: 2, location_name: 'Santa Fe,New Mexico,United States', country_iso_code: 'US', location_type: 'City' },
], 'us');

const SD: CachedSearchData = {
  cached: false,
  block: { location: 'Española, NM', national_fallback: false, ranking_titles: [{ text: 'A', scope: 'local' }], people_also_ask: [], related_searches: [] },
  meta: {
    mode: 'local', location_used: 'Española, NM', national_fallback: false, town_resolution: { status: 'listed', location_code: 1, location_name: 'x' },
    keyword_town: null, town_mismatch: null, calls: [], counts: { titles: 1, questions: 0, related: 0 }, local_domains: ['a.com'], cost_usd: 0.002, ms: 1,
  },
};

function titleResult(title: string): TitleStepResult {
  return {
    output: { title, form: 'statement', items: null, main_concern: 'price', ranking_pages: 'cost guides' },
    attempts: [{ attempt: 1, ok: true, reason: null, ms: 1, raw_length: 10 }],
    usage: [{ input_tokens: 10, output_tokens: 5 }],
    cost_usd: 0.001,
    model: 'm',
    keyword_data: { requested: false, effective: false, used: false, ms: 0 },
    prompt: { templateType: 'content_v3_title', source: 'fallback', version: 'v1', label: 'content_v3_title@code#d0881236' },
    timings: { total_ms: 1, keyword_data_ms: 0, model_ms: 1 },
    messages: { system: 'SYSTEM', user: 'USER' },
  };
}

let app: TestApp | null = null;
afterEach(async () => {
  const a = app;
  app = null;
  await a?.close();
});

async function start(opts: { env?: NodeJS.ProcessEnv; titles?: Array<string | Error>; sd?: CachedSearchData; planPage?: (userId: number, id: number) => Promise<any> } = {}) {
  const store = createMemoryContentV3Store();
  const inputs: TitleStepInput[] = [];
  const logs: string[] = [];
  let n = 0;
  const router = createContentV3WizardRouter({
    auth: fakePluginAuth({ id: 5 }, { id: 9 }),
    rateLimit: (_req, _res, next) => next(),
    store: async () => store,
    searchData: async () => opts.sd ?? SD,
    runTitle: async (input) => {
      inputs.push(input);
      const t = (opts.titles ?? ['Water heater repair cost in Española'])[Math.min(n++, (opts.titles?.length ?? 1) - 1)];
      if (t instanceof Error) throw t;
      return titleResult(t);
    },
    locations: staticLocationIndexProvider(INDEX),
    env: opts.env ?? ON,
    log: (l) => logs.push(l),
    ...(opts.planPage ? { planPage: opts.planPage } : {}),
  });
  app = await startTestApp([['/api/v1/content-v3', router]]);
  return { app, store, inputs, logs };
}

const BODY = { session_key: KEY, seed_keyword: 'water heater repair', reach: 'local', target_town: 'Española, NM', language: 'English' };

describe('POST /wizard/title', () => {
  test('409 with a plain message while CONTENT_V3_ENABLED is off; 401 without plugin auth', async () => {
    const { app } = await start({ env: {} });
    const r = await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'v3_disabled');
    assert.equal((await app.post('/api/v1/content-v3/wizard/title', BODY)).status, 401);
  });

  test('returns only the title (W15); sends search data, town, max_list_items 15 (T3); logs the rest', async () => {
    const { app, inputs, logs, store } = await start();
    const r = await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.title, 'Water heater repair cost in Española');
    assert.equal(r.body.data.form, undefined);
    assert.equal(r.body.data.main_concern, undefined);
    assert.equal(inputs[0].target_town, 'Española');
    assert.equal(inputs[0].max_list_items, MAX_LIST_ITEMS);
    assert.deepEqual(inputs[0].previous_titles, []);
    assert.equal(inputs[0].search_data?.location, 'Española, NM');
    assert.match(logs.join('\n'), /\[content-v3\] title run=iseo_tk_\w+ form=statement items=- ranking_pages="cost guides" main_concern="price"/);
    const s = await store.getSession(5, 9, KEY);
    assert.deepEqual((s!.titles as any).list, ['Water heater repair cost in Española']);
    assert.equal((s!.title_step as any).form, 'statement');
    assert.deepEqual(s!.cost, { search_data: 0.002, title: 0.001 });
  });

  test('Regenerate sends the titles already shown for this keyword (W12); a new keyword starts fresh', async () => {
    const { app, inputs } = await start({ titles: ['First title', 'Second title', 'Third title'] });
    await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS);
    await app.post('/api/v1/content-v3/wizard/title', { ...BODY, regenerate: true }, PLUGIN_HEADERS);
    assert.deepEqual(inputs[1].previous_titles, ['First title']);
    await app.post('/api/v1/content-v3/wizard/title', { ...BODY, seed_keyword: 'tankless heater', regenerate: true }, PLUGIN_HEADERS);
    assert.deepEqual(inputs[2].previous_titles, []);
  });

  test('nationwide or "Not about a specific location": no target_town in the prompt data', async () => {
    const { app, inputs } = await start();
    await app.post('/api/v1/content-v3/wizard/title', { ...BODY, reach: 'nationwide' }, PLUGIN_HEADERS);
    await app.post('/api/v1/content-v3/wizard/title', { ...BODY, target_town: '', not_about_location: true }, PLUGIN_HEADERS);
    assert.equal(inputs[0].target_town, undefined);
    assert.equal(inputs[1].target_town, undefined);
  });

  test('after 3 failed attempts: 200, empty title, a plain message (T6)', async () => {
    const failed = new StepFailedError('title', [1, 2, 3].map((a) => ({ attempt: a, ok: false, reason: 'title_too_long: 81 chars', ms: 1, raw_length: 1 })));
    const { app } = await start({ titles: [failed] });
    const r = await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.title, '');
    assert.equal(r.body.data.failed, true);
    assert.match(r.body.data.message, /Type your own title/);
  });

  test('a provider error is a plain message, never the raw text', async () => {
    const { app } = await start({ titles: [Object.assign(new Error('529 overloaded_error {"type":"error"}'), { status: 529 })] });
    const r = await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS);
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'service_unavailable');
    assert.doesNotMatch(r.body.message, /529|overloaded/);
  });

  test('the town check comes back with the title (W6)', async () => {
    const { app } = await start({ sd: { ...SD, meta: { ...SD.meta, town_mismatch: { keyword_town: 'santa fe', target_town: 'Española' } } } });
    const r = await app.post('/api/v1/content-v3/wizard/title', { ...BODY, seed_keyword: 'roof repair santa fe' }, PLUGIN_HEADERS);
    assert.deepEqual(r.body.data.town_check, { keyword_town: 'santa fe', target_town: 'Española' });
  });

  test('validation: no keyword is a plain 400', async () => {
    const { app } = await start();
    const r = await app.post('/api/v1/content-v3/wizard/title', { ...BODY, seed_keyword: '   ' }, PLUGIN_HEADERS);
    assert.equal(r.status, 400);
    assert.equal(r.body.message, 'Please enter a seed keyword.');
  });
});

describe('POST /wizard/town-check', () => {
  test('another town in the keyword → one line; the chosen town or none → null', async () => {
    const { app } = await start();
    const a = await app.post('/api/v1/content-v3/wizard/town-check', { seed_keyword: 'roof repair santa fe', target_town: 'Española, NM' }, PLUGIN_HEADERS);
    assert.deepEqual(a.body.data.town_check, { keyword_town: 'santa fe', target_town: 'Española' });
    const b = await app.post('/api/v1/content-v3/wizard/town-check', { seed_keyword: 'roof repair espanola', target_town: 'Española, NM' }, PLUGIN_HEADERS);
    assert.equal(b.body.data.town_check, null);
    const c = await app.post('/api/v1/content-v3/wizard/town-check', { seed_keyword: 'roof repair', target_town: null }, PLUGIN_HEADERS);
    assert.equal(c.body.data.town_check, null);
  });
});

test('addCost accumulates per step', () => {
  assert.deepEqual(addCost(addCost(undefined, 'title', 0.001), 'title', 0.0015), { title: 0.0025 });
});

// ---------------------------------------------------------------- Approve title (phase 5)
import type { PlannerStepInput, PlannerStepResult, PlannerStepOutput } from '../services/content-v3-steps/planner.step.js';
import type { SessionResearch } from '../services/research/research.default.js';

const PLAN: PlannerStepOutput = {
  article_type: 'cost', type_reason: 'title promises a cost', post_size: 'medium', size_reason: 'Several cost factors to cover',
  body_questions: ['What drives the price?'], faq_questions: ['Is it worth repairing?', 'How long does a repair take?'],
  searcher_profile: { situation: 'Heater leaking', main_concern: 'price', desired_outcome: 'fixed', readiness: 'comparing', their_words: ['leaking'], reassurance: 'common fix' },
  ideal_client_gap: '', owner_questions: ['What does a typical repair cost you?'], regulated_topic: false, regulated_reason: '', demand_notes: null, overlap: null,
};

function plannerResult(output: PlannerStepOutput): PlannerStepResult {
  return {
    output,
    attempts: [{ attempt: 1, ok: true, reason: null, ms: 1, raw_length: 1 }],
    usage: [], cost_usd: 0.004, model: 'm',
    keyword_data: { requested: false, effective: false, used: false, ms: 0 },
    recent_posts: { received: 0, sent: [] },
    prompt: { templateType: 'content_v3_planner', source: 'fallback', version: 'v1', label: 'content_v3_planner@code#85e5204b' },
    timings: { total_ms: 1, keyword_data_ms: 0, model_ms: 1 },
    messages: { system: 'S', user: 'U' },
  };
}

const RESEARCH_OK: SessionResearch = {
  cached: false,
  research: {
    facts: [{ token: 'S1', claim: 'Tanks last 8 to 12 years.', scope: 'national', conflict: false, source: { url: 'https://energy.gov', title: 't', date: null } }],
    follow_up_questions: [], local_conditions: [], notes: '', sources: { S1: { url: 'https://energy.gov', title: 't', date: null } }, dropped: { facts: 0, questions: 0, conditions: 0 },
  },
  status: 'ok', attempts: 1, cost_usd: 0.03, ms: 1, prompt_version: 'r', request_meta: { domain_filter: [], user_location: null, effort: 'low', model: null, max_steps: null },
};

async function startApprove(opts: { planner?: Array<PlannerStepOutput | Error>; research?: SessionResearch; session?: Record<string, unknown>; headings?: any; planPage?: (userId: number, id: number) => Promise<any> } = {}) {
  const store = createMemoryContentV3Store();
  if (opts.session) await store.mergeSession(5, 9, KEY, opts.session);
  const plannerInputs: PlannerStepInput[] = [];
  const researchReqs: any[] = [];
  const sdReqs: any[] = [];
  const logs: string[] = [];
  const router = createContentV3WizardRouter({
    auth: fakePluginAuth({ id: 5 }, { id: 9 }),
    rateLimit: (_req, _res, next) => next(),
    store: async () => store,
    searchData: async (_s, _i, req) => {
      sdReqs.push(req);
      return { ...SD, block: { ...SD.block!, people_also_ask: [{ text: 'How much is it?', scope: 'local' }] } };
    },
    runTitle: async () => titleResult('x'),
    research: async (_s, _i, req) => {
      researchReqs.push(req);
      return opts.research ?? RESEARCH_OK;
    },
    runPlanner: async (input) => {
      plannerInputs.push(input);
      const p = (opts.planner ?? [PLAN])[0];
      if (p instanceof Error) throw p;
      return plannerResult(p);
    },
    ...(opts.headings ? { rankingHeadings: async () => opts.headings } : {}),
    ...(opts.planPage ? { planPage: opts.planPage } : {}),
    locations: staticLocationIndexProvider(INDEX),
    env: ON,
    log: (l) => logs.push(l),
  });
  app = await startTestApp([['/api/v1/content-v3', router]]);
  return { app, store, plannerInputs, researchReqs, sdReqs, logs };
}

const APPROVE = { session_key: KEY, title: 'Water heater repair cost in Española', seed_keyword: 'water heater repair cost', reach: 'local', target_town: 'Española, NM', language: 'US English' };

describe('POST /wizard/approve (W3, P1–P5, G2)', () => {
  test('search data → research → planner; step 2 gets only what it shows; the rest goes to the session', async () => {
    const { app, store, plannerInputs, researchReqs, logs } = await startApprove();
    const r = await app.post('/api/v1/content-v3/wizard/approve', APPROVE, PLUGIN_HEADERS);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.plan, { article_type: 'cost', post_size: 'medium', size_reason: 'Several cost factors to cover', minimum_size: 'small', owner_questions: ['What does a typical repair cost you?'] });
    assert.equal(r.body.data.plan.body_questions, undefined);
    assert.equal(r.body.data.regulated.suggested, false);
    assert.equal(r.body.data.research.status, 'ok');
    assert.equal(researchReqs[0].target_town, 'Española');
    assert.deepEqual(researchReqs[0].local_domains, ['a.com']);
    assert.equal(researchReqs[0].people_also_ask.length, 1);
    assert.match(plannerInputs[0].research!.facts![0].claim, /Tanks last/);
    assert.equal(plannerInputs[0].minimum_size, undefined); // no number in the title: <minimum_size> left out (P0-5)
    assert.deepEqual(plannerInputs[0].size_options, { small: '600 to 1200 words', medium: '1200 to 2400 words', large: '2400 to 3600 words' });
    const s = await store.getSession(5, 9, KEY);
    assert.deepEqual((s!.plan as any).body_questions, ['What drives the price?']);
    assert.equal((s!.approved as any).title, 'Water heater repair cost in Española');
    assert.deepEqual(s!.cost, { search_data: 0.002, research: 0.03, planner: 0.004 });
    assert.match(logs.join('\n'), /\[content-v3\] approve run=\w+ niche=unknown proof=- type=cost size=medium min=small body=1 faq=2 owner=1 regulated=no research=ok fallback=no/);
  });

  test('23 Nov: stand_out and proof reach the Planner (5.2, 11.1); ranking headings too (2.1); up to 10 owner questions come back (5.1)', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `Owner question ${i + 1}?`);
    const headings = { pages: [{ scope: 'national', headings: ['What to wear', 'What to bring'] }], status: 'ok', used: 'national', tried: [], ms: 5 };
    const { app, store, plannerInputs, logs } = await startApprove({ planner: [{ ...PLAN, owner_questions: ten }], headings });
    const r = await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, stand_out: 'Written quotes.', proof: 'Licensed since 2009.' }, PLUGIN_HEADERS);
    assert.equal(r.status, 200);
    assert.equal(plannerInputs[0].stand_out, 'Written quotes.');
    assert.equal(plannerInputs[0].proof, 'Licensed since 2009.');
    assert.deepEqual(plannerInputs[0].ranking_headings, headings.pages);
    assert.deepEqual(r.body.data.plan.owner_questions, ten);
    assert.deepEqual(r.body.data.ranking_headings, { status: 'ok', pages: 1 });
    const s = await store.getSession(5, 9, KEY);
    assert.equal((s!.approved as any).proof, 'Licensed since 2009.');
    assert.equal((s!.approved as any).stand_out, 'Written quotes.');
    assert.match(logs.join('\n'), /headings=ok\/1/);
  });

  test('2.1: without the ranking-headings step (or when it fails) the Planner runs as before', async () => {
    const { app, plannerInputs } = await startApprove();
    const r = await app.post('/api/v1/content-v3/wizard/approve', APPROVE, PLUGIN_HEADERS);
    assert.equal(r.status, 200);
    assert.equal(plannerInputs[0].ranking_headings, undefined);
    assert.equal(r.body.data.ranking_headings, null);
  });

  test('P4: three Planner failures → the fallback plan, still 200', async () => {
    const failed = new StepFailedError('planner', [1, 2, 3].map((a) => ({ attempt: a, ok: false, reason: 'unreadable_json', ms: 1, raw_length: 0 })));
    const { app, store } = await startApprove({ planner: [failed] });
    const r = await app.post('/api/v1/content-v3/wizard/approve', APPROVE, PLUGIN_HEADERS);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.fallback, true);
    assert.equal(r.body.data.plan.article_type, 'cost');
    assert.equal(r.body.data.plan.post_size, 'small');
    assert.deepEqual(r.body.data.plan.owner_questions, []);
    assert.deepEqual(((await store.getSession(5, 9, KEY))!.plan as any).faq_questions, ['How much is it?']);
  });

  test('R7: research failed → the Planner runs without it', async () => {
    const { app, plannerInputs } = await startApprove({ research: { ...RESEARCH_OK, research: null, status: 'failed', cost_usd: null } });
    const r = await app.post('/api/v1/content-v3/wizard/approve', APPROVE, PLUGIN_HEADERS);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.research.status, 'failed');
    assert.equal(plannerInputs[0].research, undefined);
  });

  test('G2: list match on a Standard business; business Regulated needs no check', async () => {
    const { app } = await startApprove();
    const a = await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, title: 'Botox aftercare: what to avoid', seed_keyword: 'botox aftercare' }, PLUGIN_HEADERS);
    assert.deepEqual(a.body.data.regulated, { suggested: true, by: 'list', phrase: 'medical treatment', reason: '' });
    const b = await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, proof_level: 'regulated' }, PLUGIN_HEADERS);
    assert.equal(b.body.data.regulated.by, 'business');
  });

  test('W5: a local post needs a town or "Not about a specific location" before the plan', async () => {
    const { app, plannerInputs } = await startApprove();
    const r = await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, target_town: '' }, PLUGIN_HEADERS);
    assert.equal(r.status, 400);
    assert.match(r.body.message, /Choose the town this post is about/);
    assert.equal(plannerInputs.length, 0);
    assert.equal((await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, target_town: '', not_about_location: true }, PLUGIN_HEADERS)).status, 200);
    assert.equal((await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, target_town: '', reach: 'nationwide' }, PLUGIN_HEADERS)).status, 200);
  });

  test('B6: a typed title with a number that is not a list ("24 hour …") does not raise the minimum size', async () => {
    const { app, plannerInputs } = await startApprove();
    await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, title: '24 hour emergency plumber cost in Española', seed_keyword: '24 hour emergency plumber cost' }, PLUGIN_HEADERS);
    assert.equal(plannerInputs[0].minimum_size, undefined); // no number in the title: <minimum_size> left out (P0-5)
  });

  test('minimum size from a numbered title; a typed title runs the lookup here (W2)', async () => {
    const { app, plannerInputs, sdReqs } = await startApprove();
    await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, title: '12 signs your water heater is failing' }, PLUGIN_HEADERS);
    assert.equal(plannerInputs[0].minimum_size, 'medium');
    assert.equal(sdReqs.length, 1);
  });

  test('RO3: a numbered title larger than Large can hold is the one title-check error, before any paid call', async () => {
    const { app, plannerInputs, researchReqs, sdReqs } = await startApprove();
    const r = await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, title: '20 signs your water heater is failing' }, PLUGIN_HEADERS);
    assert.equal(r.status, 400);
    assert.match(r.body.message, /promises 20 items, more than the largest post size can hold\. Change the number in the title to 15 or fewer\./);
    assert.equal(sdReqs.length, 0);
    assert.equal(researchReqs.length, 0);
    assert.equal(plannerInputs.length, 0);
    assert.equal((await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, title: '15 signs your water heater is failing' }, PLUGIN_HEADERS)).status, 200);
  });

  test('RO4 / DC6: changing only the number keeps research and the plan; the minimum size updates', async () => {
    const { app, plannerInputs, researchReqs } = await startApprove();
    const first = await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, title: '7 signs your water heater is failing' }, PLUGIN_HEADERS);
    assert.equal(first.status, 200);
    assert.equal(plannerInputs.length, 1);
    assert.equal(researchReqs.length, 1);
    const second = await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, title: '12 signs your water heater is failing' }, PLUGIN_HEADERS);
    assert.equal(second.status, 200);
    assert.equal(second.body.data.number_only, true);
    assert.equal(second.body.data.plan.minimum_size, 'medium');
    assert.equal(second.body.data.title, '12 signs your water heater is failing');
    assert.equal(plannerInputs.length, 1, 'the Planner did not run again');
    assert.equal(researchReqs.length, 1, 'research did not run again');
    // A real title change (not only the number) reruns research and the Planner.
    const third = await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, title: '12 reasons to replace your water heater' }, PLUGIN_HEADERS);
    assert.equal(third.body.data.number_only, undefined);
    assert.equal(plannerInputs.length, 2);
  });

  test('title check blocks an empty title with a plain message; notes pass through', async () => {
    const { app } = await startApprove();
    const bad = await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, title: '  ' }, PLUGIN_HEADERS);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.message, 'Please write or generate a title first.');
    const ok = await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, title: 'Roof care tips for spring' }, PLUGIN_HEADERS);
    assert.match(ok.body.data.title_notes[0], /does not use any words/);
  });
});

describe('"Write this page" from a keyword plan', () => {
  const PAGE = { supporting: ['water heater repair cost', 'tankless water heater repair'], questions: ['How long does a water heater last?'], local_details: ['Mention Española and Santa Fe'] };
  const owner = async (userId: number, id: number) => (userId === 5 && id === 77 ? PAGE : undefined);

  test('title: the page\'s supporting searches and questions come first in the search data; other users\' pages are not read', async () => {
    const asked: Array<[number, number]> = [];
    const { app, inputs, logs } = await start({ planPage: async (u, id) => { asked.push([u, id]); return owner(u, id); } });
    const r = await app.post('/api/v1/content-v3/wizard/title', { ...BODY, plan_item_id: 77 }, PLUGIN_HEADERS);
    assert.equal(r.status, 200);
    assert.deepEqual(asked, [[5, 77]], 'looked up for the signed-in user, by id only');
    assert.deepEqual(inputs[0].search_data?.related_searches?.map((x) => x.text), PAGE.supporting);
    assert.deepEqual(inputs[0].search_data?.people_also_ask?.map((x) => x.text), PAGE.questions);
    assert.equal(inputs[0].search_data?.related_searches?.[0].scope, 'local');
    assert.equal(inputs[0].search_data?.ranking_titles?.length, 1, 'the live data stays');
    assert.match(logs.join('\n'), /plan_item=77 type=- supporting=2 questions=1 local=1/);

    const other = await app.post('/api/v1/content-v3/wizard/title', { ...BODY, plan_item_id: 78 }, PLUGIN_HEADERS);
    assert.equal(other.status, 200);
    assert.deepEqual(inputs[1].search_data?.related_searches, [], 'not this user\'s page: live data alone');
  });

  test('title: without a page id, or when the page cannot be read, the step runs as before', async () => {
    const { app, inputs } = await start({ planPage: async () => { throw new Error('db down'); } });
    assert.equal((await app.post('/api/v1/content-v3/wizard/title', { ...BODY, plan_item_id: 77 }, PLUGIN_HEADERS)).status, 200);
    assert.equal((await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS)).status, 200);
    assert.deepEqual(inputs.map((i) => i.search_data?.related_searches), [[], []]);
    assert.equal((await app.post('/api/v1/content-v3/wizard/title', { ...BODY, plan_item_id: -1 }, PLUGIN_HEADERS)).status, 400);
  });

  test('approve: Research is asked the page\'s questions too; the Planner gets the page\'s searches first', async () => {
    const { app, plannerInputs, researchReqs } = await startApprove({ planPage: owner });
    const r = await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, plan_item_id: 77 }, PLUGIN_HEADERS);
    assert.equal(r.status, 200);
    assert.deepEqual(researchReqs[0].people_also_ask.map((x: any) => x.text), ['How long does a water heater last?', 'How much is it?']);
    assert.deepEqual(plannerInputs[0].search_data?.related_searches?.map((x) => x.text), PAGE.supporting);
    assert.deepEqual(plannerInputs[0].search_data?.people_also_ask?.map((x) => x.text), ['How long does a water heater last?', 'How much is it?']);
  });
});

describe('GET /niches', () => {
  test('the niche list for the Business details picker, with default proof levels', async () => {
    const { app } = await start();
    const r = await app.get('/api/v1/content-v3/niches', PLUGIN_HEADERS);
    assert.equal(r.status, 200);
    const dental = r.body.data.niches.find((n: any) => n.key === 'dental');
    assert.equal(dental.proof_level, 'regulated');
    assert.equal(dental.profile_name, 'Health and care');
    assert.equal(r.body.data.profiles.length, 8);
  });
});

describe('bulk additions (phase 10)', () => {
  test('a bulk title request can lower <max_list_items> to what the chosen size holds', async () => {
    const { app, inputs } = await start();
    await app.post('/api/v1/content-v3/wizard/title', { ...BODY, max_list_items: 8 }, PLUGIN_HEADERS);
    assert.equal(inputs[0].max_list_items, 8);
    const bad = await app.post('/api/v1/content-v3/wizard/title', { ...BODY, max_list_items: 40 }, PLUGIN_HEADERS);
    assert.equal(bad.status, 400);
  });

  test('approve stores the bulk batch in the session (for the post history row)', async () => {
    const { app, store } = await startApprove();
    await app.post('/api/v1/content-v3/wizard/approve', { ...APPROVE, bulk_batch: 'bulk_42' }, PLUGIN_HEADERS);
    assert.equal((await store.getSession(5, 9, KEY))!.bulk_batch, 'bulk_42');
  });
});

// ---------------------------------------------------------------- B-5 cost exposure, B-3 deadlines
import { createMemoryQuotaStore, freeStepGuard, QUOTA_MESSAGE, type FreeStep, type FreeStepLimit } from '../services/content-v3/quota.js';
import { PLANNER_RESERVE_MS } from './content-v3-wizard.handler.js';

async function startGuarded(opts: { limits?: Partial<Record<FreeStep, FreeStepLimit>>; env?: NodeJS.ProcessEnv; now?: number; titleDeadlineMs?: number; approveDeadlineMs?: number } = {}) {
  const store = createMemoryContentV3Store();
  const quota = createMemoryQuotaStore();
  const limits = { title: { base: 2, per_article: 1 }, town_check: { base: 1, per_article: 0 }, approve: { base: 1, per_article: 1 }, ...opts.limits };
  const seen: { title?: number; research?: number; planner?: number } = {};
  const router = createContentV3WizardRouter({
    auth: fakePluginAuth({ id: 5 }, { id: 9 }),
    rateLimit: (_req, _res, next) => next(),
    store: async () => store,
    searchData: async () => SD,
    runTitle: async (_input, o) => {
      seen.title = o.deadlineAt;
      return titleResult('Water heater repair cost in Española');
    },
    research: async (_s, _i, _req, o) => {
      seen.research = o?.deadlineAt;
      return RESEARCH_OK;
    },
    runPlanner: async (_input, o) => {
      seen.planner = o.deadlineAt;
      return plannerResult(PLAN);
    },
    locations: staticLocationIndexProvider(INDEX),
    freeStepGuard: (step) => freeStepGuard(step, async () => quota, { limits, log: () => {} }),
    titleDeadlineMs: opts.titleDeadlineMs,
    approveDeadlineMs: opts.approveDeadlineMs,
    now: opts.now !== undefined ? () => opts.now! : undefined,
    env: opts.env ?? ON,
    log: () => {},
  });
  app = await startTestApp([['/api/v1/content-v3', router]]);
  return { app, quota, seen };
}

describe('B-5: daily allowance for the free steps', () => {
  test('title: refused with 429 and a plain message past the allowance; an article lifts it at once', async () => {
    const { app, quota } = await startGuarded();
    assert.equal((await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS)).status, 200);
    assert.equal((await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS)).status, 200);
    const refused = await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS);
    assert.equal(refused.status, 429);
    assert.equal(refused.body.error, 'rate_limited');
    assert.equal(refused.body.message, QUOTA_MESSAGE);
    // Refusals are not counted: one article (allowance 2 + 1) gives exactly one more title.
    await quota.countArticle(5);
    assert.equal((await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS)).status, 200);
    assert.equal((await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS)).status, 429);
  });

  test('approve and town check have their own counters', async () => {
    const { app } = await startGuarded();
    assert.equal((await app.post('/api/v1/content-v3/wizard/approve', APPROVE, PLUGIN_HEADERS)).status, 200);
    assert.equal((await app.post('/api/v1/content-v3/wizard/approve', APPROVE, PLUGIN_HEADERS)).status, 429);
    const town = { seed_keyword: 'roof repair santa fe', target_town: 'Española, NM' };
    assert.equal((await app.post('/api/v1/content-v3/wizard/town-check', town, PLUGIN_HEADERS)).status, 200);
    assert.equal((await app.post('/api/v1/content-v3/wizard/town-check', town, PLUGIN_HEADERS)).status, 429);
    assert.equal((await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS)).status, 200, 'title untouched');
  });

  test('the switch comes first: with v3 off nothing is counted', async () => {
    const { app, quota } = await startGuarded({ env: {} });
    assert.equal((await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS)).status, 409);
    assert.equal(quota.counts.size, 0);
  });

  test('M1: with the v3 tables missing the steps answer v3 off', async () => {
    const store = createMemoryContentV3Store();
    const router = createContentV3WizardRouter({
      auth: fakePluginAuth({ id: 5 }, { id: 9 }),
      rateLimit: (_req, _res, next) => next(),
      store: async () => store,
      searchData: async () => SD,
      runTitle: async () => titleResult('x'),
      locations: staticLocationIndexProvider(INDEX),
      env: ON,
      ready: async () => false,
      log: () => {},
    });
    app = await startTestApp([['/api/v1/content-v3', router]]);
    const r = await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'v3_disabled');
  });

  test('GET /niches answers only while v3 is on', async () => {
    const off = await startGuarded({ env: {} });
    const r = await off.app.get('/api/v1/content-v3/niches', PLUGIN_HEADERS);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'v3_disabled');
  });
});

describe('B-3: wizard request deadlines', () => {
  test('title: the step gets now + 200 s by default', async () => {
    const { app, seen } = await startGuarded({ now: 1_000_000 });
    await app.post('/api/v1/content-v3/wizard/title', BODY, PLUGIN_HEADERS);
    assert.equal(seen.title, 1_000_000 + 200_000);
  });

  test('approve: the Planner gets now + 360 s; research stops 150 s earlier to leave it time', async () => {
    const { app, seen } = await startGuarded({ now: 1_000_000 });
    assert.equal((await app.post('/api/v1/content-v3/wizard/approve', APPROVE, PLUGIN_HEADERS)).status, 200);
    assert.equal(seen.planner, 1_000_000 + 360_000);
    assert.equal(seen.research, 1_000_000 + 360_000 - PLANNER_RESERVE_MS);
  });

  test('a short approve budget keeps half of it for the Planner', async () => {
    const { app, seen } = await startGuarded({ now: 0, approveDeadlineMs: 120_000 });
    await app.post('/api/v1/content-v3/wizard/approve', APPROVE, PLUGIN_HEADERS);
    assert.equal(seen.research, 60_000);
    assert.equal(seen.planner, 120_000);
  });
});
