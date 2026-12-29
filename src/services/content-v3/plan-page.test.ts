import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAGE_TYPE_BRIEFS, PAGE_TYPE_INSTRUCTIONS, pageTypeBrief, PLAN_PAGE_LIMITS, PLAN_PAGE_WRITER_SEARCHES, parsePlanPage, planPageCoverage, planPageFromItem, planPageInstruction, withPlanPage } from './plan-page.js';
import { createMemoryPlanStore } from '../../models/keyword-plans.js';

test('parsePlanPage: bounded, trimmed, drops plan-level advice; empty → undefined', () => {
  assert.equal(parsePlanPage(undefined), undefined);
  assert.equal(parsePlanPage({ supporting: [], questions: [' '], local_details: [] }), undefined);
  const p = parsePlanPage({
    supporting: Array.from({ length: 40 }, (_, i) => `kw ${i}`),
    questions: ['  Is it  safe? ', 7, 'x'.repeat(300)],
    local_details: ['Name the area: Tampa, FL', 'Link to this page from every article in the plan'],
  })!;
  assert.equal(p.supporting.length, PLAN_PAGE_LIMITS.supporting);
  assert.deepEqual(p.questions[0], 'Is it safe?');
  assert.equal(p.questions[1].length, PLAN_PAGE_LIMITS.text);
  assert.deepEqual(p.local_details, ['Name the area: Tampa, FL']);
});

test('withPlanPage: plan items first, duplicates of live data dropped, no page → same block', () => {
  const block = { location: 'Tampa, FL', related_searches: [{ text: 'Roof repair Tampa', scope: 'local' as const }, { text: 'roof leak', scope: 'local' as const }], people_also_ask: [{ text: 'How much is a roof?', scope: 'national' as const }] };
  assert.equal(withPlanPage(block, undefined, 'local'), block);
  const out = withPlanPage(block, { supporting: ['roof repair tampa', 'emergency roof repair'], questions: ['How much is a roof'], local_details: [] }, 'local')!;
  assert.equal(out.location, 'Tampa, FL');
  assert.deepEqual(out.related_searches!.map((x) => x.text), ['roof repair tampa', 'emergency roof repair', 'roof leak']);
  assert.deepEqual(out.people_also_ask, [{ text: 'How much is a roof', scope: 'local' }]);
  const none = withPlanPage(null, { supporting: ['a'], questions: [], local_details: [] }, 'national')!;
  assert.deepEqual(none, { related_searches: [{ text: 'a', scope: 'national' }], people_also_ask: [] });
});

test('planPageInstruction: the page\'s searches, then local details, then the user\'s own text', () => {
  assert.equal(planPageInstruction(undefined, ' x '), 'x');
  assert.equal(planPageInstruction(undefined, ''), undefined);
  assert.equal(planPageInstruction({ supporting: [], questions: [], local_details: ['a', 'b'] }), 'Local details to include where they fit naturally: a; b.');
  const full = planPageInstruction({ supporting: Array.from({ length: 20 }, (_, i) => `kw ${i}`), questions: ['q?'], local_details: ['Tampa'] }, 'Own text.')!.split('\n');
  assert.equal(full.length, 3);
  assert.match(full[0], /^This page is also the answer to these searches: kw 0; kw 1;.*kw 11\. Cover each one/);
  assert.ok(!full[0].includes('kw 12'), `at most ${PLAN_PAGE_WRITER_SEARCHES} searches`);
  assert.match(full[0], /Never list them as keywords/);
  assert.equal(full[1], 'Local details to include where they fit naturally: Tampa.');
  assert.equal(full[2], 'Own text.');
});

test('planPageCoverage: a search counts when its meaningful words are in the article (word forms folded)', () => {
  assert.equal(planPageCoverage(undefined, '<p>x</p>'), null);
  const page = { supporting: ['tankless water heater repair', 'water heaters near me', 'boiler installation cost'], questions: [], local_details: [] };
  const c = planPageCoverage(page, '<h2>Repairing a tankless water heater</h2><p>Most water heater jobs&nbsp;take a day.</p>')!;
  assert.equal(c.supporting, 3);
  assert.equal(c.covered, 2);
  assert.deepEqual(c.missing, ['boiler installation cost']);
});

test('planPageFromItem: a saved page as the brief (outline = its questions); only its owner can read it', async () => {
  assert.equal(planPageFromItem(null), undefined);
  assert.deepEqual(
    planPageFromItem({ supporting: ['roof leak repair'], outline: ['How long does a roof last?'], local_details: ['Name the area: Tampa, FL', 'Link to this page from every article in the plan'] }),
    { supporting: ['roof leak repair'], questions: ['How long does a roof last?'], local_details: ['Name the area: Tampa, FL'] },
  );
  const store = createMemoryPlanStore();
  const id = await store.create({ user_id: 3, website_id: 7, seed: 'roof repair', country_iso: 'us', service_area: {}, area_label: 'Tampa, FL', business: null, credits_charged: 0, rank_location_code: null });
  await store.saveItems(id, [{
    page_type: 'service', main_keyword: 'roof repair', supporting: ['roof leak repair'], demand_label: 'Steady', demand: 50, demand_measured: true, chance: 0.5, score: 1,
    score_parts: { demand: 50, intent: 1, chance: 0.5, customer_value: 1, adjustments: 1 }, outline: ['How long does a roof last?'], local_details: [], map_firms: [], ai_summary: false, checked: true,
  }]);
  const { items } = (await store.get(id, { user_id: 3 }))!;
  assert.deepEqual(planPageFromItem(await store.itemForUser(items[0].id, 3))?.supporting, ['roof leak repair']);
  assert.equal(planPageFromItem(await store.itemForUser(items[0].id, 3))?.page_type, 'service', 'the card\'s page type reaches the writer');
  assert.equal(await store.itemForUser(items[0].id, 4), null, 'another user\'s page is not read');
});

test('the page type reaches the Writer first (30 Dec 2026); an unknown type is ignored', () => {
  const page = parsePlanPage({ supporting: ['roof leak repair'], questions: [], local_details: ['Tampa'], page_type: 'service' })!;
  const lines = planPageInstruction(page, 'Own text.')!.split('\n');
  assert.equal(lines[0], PAGE_TYPE_INSTRUCTIONS.service);
  assert.match(lines[0], /ready to hire/);
  assert.match(lines[1], /^This page is also the answer to these searches: roof leak repair\./);
  assert.equal(lines[3], 'Own text.');
  assert.equal(parsePlanPage({ page_type: 'wider_article' })!.page_type, 'wider_article', 'a type alone is a brief');
  assert.equal(parsePlanPage({ supporting: ['a'], page_type: 'skip' })!.page_type, undefined);
  assert.match(planPageInstruction({ supporting: [], questions: [], local_details: [], page_type: 'wider_article' })!, /not a sales page/);
});

test('page type reaches the Title and Planner as <page_type> (31 Dec 2026)', async () => {
  const { buildTitleUserMessage } = await import('../content-v3-steps/title.step.js');
  const { buildPlannerUserMessage } = await import('../content-v3-steps/planner.step.js');
  const page = parsePlanPage({ page_type: 'service' });
  assert.equal(pageTypeBrief(page), PAGE_TYPE_BRIEFS.service);
  assert.equal(pageTypeBrief(undefined), undefined);
  assert.match(buildTitleUserMessage({ seed_keyword: 'water heater replacement', page_type: pageTypeBrief(page) }, null), /<page_type>The business's service page[^<]*Not a how-to guide/);
  assert.doesNotMatch(buildTitleUserMessage({ seed_keyword: 'x' }, null), /page_type/, 'no plan page: no tag');
  assert.match(buildPlannerUserMessage({ title: 'T', seed_keyword: 'x', page_type: PAGE_TYPE_BRIEFS.wider_article }, null, []), /<page_type>An article[^<]*not a sales page/);
});
