import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTestChain, type TestChainParams } from './test-chain.js';
import { CASE_STUDY_1 } from '../content-v3/benchmark/case-study-1.js';

const PARAMS: TestChainParams = {
  seed_keyword: CASE_STUDY_1.seed_keyword, niche: CASE_STUDY_1.niche, title: CASE_STUDY_1.title, post_size: 'small', reach: 'local', target_town: 'Santa Fe',
  business_name: CASE_STUDY_1.business_name, proof: CASE_STUDY_1.proof, stand_out: CASE_STUDY_1.stand_out, post_answers: [...CASE_STUDY_1.post_answers], toc_pref: 'omit', fixtures: 'case-study-1',
};

test('fixtures: no search data or research call; stage plan returns the plan with up to 10 owner questions; stage write takes it back', async () => {
  const called: string[] = [];
  const plannerInputs: any[] = [];
  const generated: any[] = [];
  const deps = {
    searchData: async () => { called.push('searchData'); throw new Error('no'); },
    title: async () => { called.push('title'); throw new Error('no'); },
    research: async () => { called.push('research'); throw new Error('no'); },
    planner: async (input: any) => { plannerInputs.push(input); return { output: { ...CASE_STUDY_1.plan }, cost_usd: 0.01, messages: { system: 'S', user: 'P' }, prompt: { label: 'p' }, keyword_data: null } as any; },
    generate: async (input: any) => { generated.push(input); return { messages: { system: 'S', user: 'U' } } as any; },
  };
  const plan = await runTestChain({ ...PARAMS, stage: 'plan' }, deps);
  assert.deepEqual(called, []);
  assert.equal(plan.article, null);
  assert.equal(plan.plan_state.plan.owner_questions.length, 10);
  assert.equal(plannerInputs[0].proof, CASE_STUDY_1.proof);
  assert.equal(plannerInputs[0].ranking_headings.length, 3);
  assert.equal(plannerInputs[0].research.facts.length, 20);
  assert.equal(generated.length, 0);
  const write = await runTestChain({ ...PARAMS, stage: 'write', plan_state: plan.plan_state }, deps);
  assert.equal(plannerInputs.length, 1, 'write: no new Planner call');
  assert.equal(generated[0].post_answers.length, 5);
  assert.equal(generated[0].proof, CASE_STUDY_1.proof);
  assert.equal(generated[0].toc_pref, 'omit');
  assert.equal(generated[0].research.local_conditions[0].token, 'S10');
  assert.ok(write.article);
  const fixed = await runTestChain({ ...PARAMS, stage: 'plan', plan_mode: 'fixed' }, deps);
  assert.equal(plannerInputs.length, 1, 'fixed plan: the case study\'s Planner output, no call');
  assert.equal(fixed.plan.body_questions.length, 4);
});

test('plan_page: its searches and questions lead the Planner\'s search data, its local details reach the Writer', async () => {
  const plannerInputs: any[] = [];
  const generated: any[] = [];
  const deps = {
    searchData: async () => { throw new Error('no'); },
    title: async () => { throw new Error('no'); },
    research: async () => { throw new Error('no'); },
    planner: async (input: any) => { plannerInputs.push(input); return { output: { ...CASE_STUDY_1.plan }, cost_usd: 0, messages: { system: 'S', user: 'P' }, prompt: { label: 'p' }, keyword_data: null } as any; },
    generate: async (input: any) => { generated.push(input); return { messages: { system: 'S', user: 'U' } } as any; },
  };
  const plan_page = { supporting: ['chair yoga santa fe'], questions: ['Is chair yoga good for seniors?'], local_details: ['Name the area: Santa Fe, NM'] };
  await runTestChain({ ...PARAMS, anything_else: 'Keep it short.', plan_page }, deps);
  const sd = plannerInputs[0].search_data;
  assert.deepEqual(sd.related_searches[0], { text: 'chair yoga santa fe', scope: 'local' });
  assert.deepEqual(sd.people_also_ask[0], { text: 'Is chair yoga good for seniors?', scope: 'local' });
  assert.ok(sd.people_also_ask.length > 1, 'the live questions stay after the plan\'s');
  assert.match(generated[0].anything_else, /^This page is also the answer to these searches: chair yoga santa fe\. /);
  assert.equal(generated[0].anything_else.split('\n').slice(1).join('\n'), 'Local details to include where they fit naturally: Name the area: Santa Fe, NM.\nKeep it short.');
  // Without a plan page nothing changes.
  await runTestChain({ ...PARAMS, anything_else: 'Keep it short.' }, deps);
  assert.equal(generated[1].anything_else, 'Keep it short.');
  assert.notDeepEqual(plannerInputs[1].search_data.related_searches?.[0], { text: 'chair yoga santa fe', scope: 'local' });
});
