import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLAN_PAGE_LIMITS, parsePlanPage, planPageInstruction, withPlanPage } from './plan-page.js';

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

test('planPageInstruction: local details first, then the user\'s own text', () => {
  assert.equal(planPageInstruction(undefined, ' x '), 'x');
  assert.equal(planPageInstruction(undefined, ''), undefined);
  assert.equal(planPageInstruction({ supporting: [], questions: [], local_details: ['a', 'b'] }), 'Local details to include where they fit naturally: a; b.');
});
