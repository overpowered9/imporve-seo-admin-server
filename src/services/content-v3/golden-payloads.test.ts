/**
 * Golden payloads, one per prompt step (Task 1, Phase 3): what each step sends must follow the
 * canonical data template (P1.data, P2.input, P3.data, P4.user) — tag names and order, nesting,
 * empty tags left out, the one task line last — and its system prompt must hash to the canonical
 * text. The expected tag order is read from the canonical templates themselves, so these tests
 * cannot drift from the artifact.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CANONICAL_BLOCKS } from './canonical-prompts.generated.js';
import { buildTitleUserMessage } from '../content-v3-steps/title.step.js';
import { buildPlannerUserMessage } from '../content-v3-steps/planner.step.js';
import { buildResearchInput, RESEARCH_PROMPT_DEF } from '../research/prompt.js';
import { buildWriterUserMessage, type WriterUserInput } from '../writer/user-message.js';
import { buildWriterSystem, WRITER_BLOCK_ORDER } from '../writer/prompt.js';
import { V3_STEP_PROMPT_DEFS } from '../content-v3-steps/prompts.js';
import { DEFAULT_SIZE_OPTIONS } from '../content-v3-steps/types.js';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
// 27 Nov 2026: the Cleanup and Repair system prompts (23 Nov text); any change to a block, the order or
// the separator changes these, on purpose.
const CLEANUP_SYSTEM_SHA = '8a0d9230152cf84413f33d9a2fefab915d15a1213edc715a7554c92c3346b96d';
const REPAIR_SYSTEM_SHA = 'ad86a36f1083abac462448e26a3afdc4f95d66228de2420a9e0793e79cad802c';
/** Top-level tags in order (lines that start with "<name" at column 0). */
const topTags = (t: string) => t.split('\n').map((l) => /^<([a-z_]+)[ >]/.exec(l)?.[1]).filter((x): x is string => !!x);
/** Tags at the first nesting level inside a parent block (two-space indent). */
const childTags = (t: string, parent: string) => {
  const m = new RegExp(`^<${parent}[^>]*>\\n([\\s\\S]*?)\\n</${parent}>`, 'm').exec(t);
  return m ? m[1].split('\n').map((l) => /^ {2}<([a-z_]+)[ >]/.exec(l)?.[1]).filter((x): x is string => !!x) : [];
};
const lastLine = (t: string) => t.trimEnd().split('\n').pop();
/** The template's order restricted to the tags actually sent (left-out tags are allowed). */
function assertOrder(sent: string[], template: string[], what: string) {
  for (const t of sent) assert.ok(template.includes(t), `${what}: <${t}> is not in the canonical template`);
  const idx = sent.map((t) => template.indexOf(t));
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b), `${what}: tags out of the template's order: ${sent.join(', ')}`);
}
const noBlankTags = (t: string, what: string) => assert.doesNotMatch(t, /<([a-z_]+)(?: [^>]*)?>\s*<\/\1>/, `${what}: a blank tag was sent`);

const SEARCH_DATA = {
  location: 'Palo Alto, CA',
  national_fallback: false,
  ranking_titles: [{ text: 'Water heater repair cost guide', scope: 'local' as const }],
  people_also_ask: [{ text: 'How much does a plumber charge to fix a water heater?', scope: 'local' as const }],
  related_searches: [{ text: 'tankless water heater repair cost', scope: 'national' as const }],
};

describe('golden payload: Title (P1.system + P1.data)', () => {
  const template = CANONICAL_BLOCKS['P1.data'].text;
  test('system prompt hash = canonical P1.system', () => {
    assert.equal(sha(V3_STEP_PROMPT_DEFS.title.fallback), CANONICAL_BLOCKS['P1.system'].sha256);
  });
  test('full input: every tag in template order, search_data children in order with scope attrs, task line last', () => {
    const u = buildTitleUserMessage({
      seed_keyword: 'water heater repair cost', language: 'English (US)', niche: 'Plumbing', reach: 'local', proof_level: 'standard',
      ideal_client: 'Homeowners in older houses', target_town: 'Palo Alto', featured_service: 'Water heater repair', search_data: SEARCH_DATA,
      max_list_items: 15, previous_titles: ['Water heater repair cost in Palo Alto'],
    }, null);
    assert.deepEqual(topTags(u), topTags(template));
    assert.deepEqual(childTags(u, 'search_data'), childTags(template, 'search_data'));
    assert.match(u, /<search_data location="Palo Alto, CA" national_fallback="no">/);
    assert.match(u, /<people_also_ask count="1">/);
    assert.match(u, /<item scope="national">tankless water heater repair cost<\/item>/);
    assert.equal(lastLine(u), lastLine(template));
    noBlankTags(u, 'title');
  });
  test('minimal input: missing tags are left out, never sent blank; the "Do not feed the title" fields never appear', () => {
    const u = buildTitleUserMessage({ seed_keyword: 'water heater repair cost', language: 'English (US)', ideal_client: '  ', target_town: '' }, null);
    assertOrder(topTags(u), topTags(template), 'title');
    assert.deepEqual(topTags(u), ['seed_keyword', 'language']);
    noBlankTags(u, 'title');
    assert.doesNotMatch(u, /post_size|business_description|stand_out|business_name|<cta|phone/);
    assert.equal(lastLine(u), 'Write the title.');
  });
});

describe('golden payload: Research (P2.instructions + P2.input)', () => {
  const template = CANONICAL_BLOCKS['P2.input'].text;
  test('instructions hash = canonical P2.instructions', () => {
    assert.equal(sha(RESEARCH_PROMPT_DEF.fallback), CANONICAL_BLOCKS['P2.instructions'].sha256);
  });
  test('full and minimal input follow the template; PAA items carry their scope; task line last', () => {
    const full = buildResearchInput({
      title: 'Water heater repair cost in Palo Alto', seed_keyword: 'water heater repair cost', language: 'English (US)', niche: 'Plumbing',
      featured_service: 'Water heater repair', reach: 'local', target_town: 'Palo Alto', people_also_ask: SEARCH_DATA.people_also_ask,
    });
    assert.deepEqual(topTags(full), topTags(template));
    assert.match(full, /<people_also_ask>\n {2}<item scope="local">/);
    assert.equal(lastLine(full), lastLine(template));
    const min = buildResearchInput({ title: 'T', seed_keyword: 'k', reach: 'nationwide' });
    assert.deepEqual(topTags(min), ['title', 'seed_keyword', 'reach']);
    noBlankTags(min, 'research');
  });
});

describe('golden payload: Planner (P3.system + P3.data)', () => {
  const template = CANONICAL_BLOCKS['P3.data'].text;
  test('system prompt hash = canonical P3.system', () => {
    assert.equal(sha(V3_STEP_PROMPT_DEFS.planner.fallback), CANONICAL_BLOCKS['P3.system'].sha256);
  });
  test('numbered title: every tag in template order, including <minimum_size>; task line last', () => {
    const u = buildPlannerUserMessage({
      title: '7 signs your water heater is failing', seed_keyword: 'water heater failing', language: 'English (US)', niche: 'Plumbing', reach: 'local',
      proof_level: 'standard', ideal_client: 'Homeowners', target_town: 'Palo Alto', featured_service: 'Water heater repair', business_description: 'Family plumbers.',
      stand_out: 'Written quotes.', proof: 'Licensed since 2009.',
      search_data: SEARCH_DATA, ranking_headings: [{ scope: 'national', headings: ['Signs of failure', 'Repair or replace'] }], research: { facts: [{ claim: 'Repairs cost $150 to $600.', scope: 'national', token: 'S1' }] } as any,
      size_options: DEFAULT_SIZE_OPTIONS, minimum_size: 'medium',
    }, null, []);
    assert.deepEqual(topTags(u), topTags(template));
    assert.match(u, /<size_options>small: 600 to 1200 words \| medium: 1200 to 2400 words \| large: 2400 to 3600 words<\/size_options>/);
    // 2.1 / 5.4: one <page> per ranking page, headings joined by " · ", scope kept.
    assert.match(u, /<ranking_headings>\n {2}<page scope="national">Signs of failure · Repair or replace<\/page>\n<\/ranking_headings>/);
    assert.deepEqual(childTags(u, 'ranking_headings'), childTags(template, 'ranking_headings'));
    assert.equal(lastLine(u), lastLine(template));
    noBlankTags(u, 'planner');
  });
  test('no number in the title: <minimum_size> is left out (data contract), the rest unchanged', () => {
    const u = buildPlannerUserMessage({ title: 'Water heater repair cost', seed_keyword: 'water heater repair cost', size_options: DEFAULT_SIZE_OPTIONS }, null, []);
    assertOrder(topTags(u), topTags(template), 'planner');
    assert.ok(!topTags(u).includes('minimum_size'));
    noBlankTags(u, 'planner');
  });
});

describe('golden payload: Writer (P4.core + six rules blocks + P4.user)', () => {
  const template = CANONICAL_BLOCKS['P4.user'].text;
  test('system prompt = core + the six blocks in the fixed order, each tagged, one blank line between; hash pinned', () => {
    const s = buildWriterSystem();
    const parts = [CANONICAL_BLOCKS['P4.core'].text, ...WRITER_BLOCK_ORDER.map(([name]) => {
      const id = ({ rules_no_invention: 'R.no_invention', rules_reader_first: 'R.reader_first', rules_human_style: 'R.human_style', rules_formatting: 'R.formatting', rules_seo: 'R.seo', rules_local_seo: 'R.local_seo' } as const)[name];
      return `<${name}>\n${CANONICAL_BLOCKS[id].text}\n</${name}>`;
    })];
    assert.equal(s, parts.join('\n\n'));
    assert.deepEqual(WRITER_BLOCK_ORDER.map(([n]) => n), ['rules_no_invention', 'rules_reader_first', 'rules_human_style', 'rules_formatting', 'rules_seo', 'rules_local_seo']);
    // Identical for every article (the prompt cache depends on it). Pinned: any change to a block, the
    // order (Q-A) or the separator changes this hash, on purpose.
    // 27 Nov 2026: the 23 Nov changes applied (was 65aec39b… with the 25 Oct text).
    assert.equal(sha(s), '52176e1d25a7d7afc1fc62c6521adf3c848b2e30fd2f1bb27e0fa9ee3a9721e1');
  });
  test('full input: tags in template order, <searcher_profile> with six children, research facts S1… and <local_conditions>; no <article_type>', () => {
    const input: WriterUserInput = {
      nicheProfile: '<niche_profile>\nNICHE: Plumbing.\n</niche_profile>', blueprint: '<blueprint>\nARTICLE TYPE: Cost guide.\n</blueprint>', recentHeadings: '<recent_headings>\n  <heading>A</heading>\n</recent_headings>',
      title: 'Water heater repair cost in Palo Alto', seed_keyword: 'water heater repair cost', language: 'English (US)', post_size: 'medium',
      business_name: 'Bay Flow Plumbing', niche: 'Plumbing', reach: 'local', target_town: 'Palo Alto', featured_service: 'Water heater repair',
      business_description: 'Family plumbers.', stand_out: 'Written quotes.', proof: 'Licensed since 2009.', proof_level: 'standard', ideal_client: 'Homeowners', tone: 'Friendly', point_of_view: 'we',
      cta: { text: 'Book a check', url: 'https://example.com', phone: '650-555-0100' }, post_answers: [{ question: 'Typical cost?', answer: '$250 to $450.' }],
      anything_else: 'Mention tankless units.',
      searcher_profile: { situation: 's', main_concern: 'm', desired_outcome: 'd', readiness: 'comparing', their_words: ['leaking'], reassurance: 'r' },
      research: { facts: [{ token: 'S1', claim: 'Repairs cost $150 to $600.', scope: 'national', conflict: false, source: {} as any }], follow_up_questions: [], local_conditions: [{ token: 'S2', claim: 'Seismic straps required.', source: {} as any }], notes: '', sources: {}, dropped: { facts: 0, questions: 0, conditions: 0 } },
    };
    const u = buildWriterUserMessage(input);
    assert.deepEqual(topTags(u), topTags(template));
    assert.deepEqual(childTags(u, 'searcher_profile'), childTags(template, 'searcher_profile'));
    assert.match(u, /<research>\n {2}<facts>\n {4}<fact id="S1" scope="national">/);
    assert.match(u, /<local_conditions>\n {4}<condition id="S2">/);
    assert.match(u, /<cta url="https:\/\/example\.com" phone="650-555-0100">Book a check<\/cta>/);
    // 11.2 / F14: answers carry IDs O1…; question and answer travel inside the tag.
    assert.deepEqual(childTags(u, 'post_answers'), childTags(template, 'post_answers').slice(0, 1));
    assert.match(u, /<post_answers>\n {2}<answer id="O1">Question: Typical cost\? Answer: \$250 to \$450\.<\/answer>\n<\/post_answers>/);
    // 1.2 / F15: the proof level the no-invention line refers to; 7.2: proof after stand_out.
    assert.match(u, /<reach>local<\/reach>\n<proof_level>standard<\/proof_level>/);
    assert.match(u, /<stand_out>Written quotes\.<\/stand_out>\n<proof>Licensed since 2009\.<\/proof>/);
    assert.doesNotMatch(u, /<article_type>/);
    assert.equal(lastLine(u), lastLine(template));
    noBlankTags(u, 'writer');
  });
  test('minimal input: missing tags left out (no recent headings on a first post, no research, no CTA)', () => {
    const u = buildWriterUserMessage({ nicheProfile: '<niche_profile>\nN\n</niche_profile>', blueprint: '<blueprint>\nB\n</blueprint>', recentHeadings: '', title: 'T', seed_keyword: 'k', post_size: 'small' });
    assertOrder(topTags(u), topTags(template), 'writer');
    assert.deepEqual(topTags(u), ['niche_profile', 'blueprint', 'title', 'seed_keyword', 'post_size']);
    noBlankTags(u, 'writer');
  });
});

describe('golden payload: Cleanup (P5.system + six blocks + R.audit, P5.data) and Repair (P6)', async () => {
  const { buildCleanupSystem, buildRepairSystem } = await import('../writer/audit-prompts.js');
  const { buildCleanupUserMessage, buildRepairUserMessage } = await import('../writer/audit-steps.js');
  const BLOCK_IDS = { rules_no_invention: 'R.no_invention', rules_reader_first: 'R.reader_first', rules_human_style: 'R.human_style', rules_formatting: 'R.formatting', rules_seo: 'R.seo', rules_local_seo: 'R.local_seo' } as const;
  const blocks = WRITER_BLOCK_ORDER.map(([name]) => `<${name}>\n${CANONICAL_BLOCKS[BLOCK_IDS[name]].text}\n</${name}>`);
  const DATA = {
    nicheProfile: '<niche_profile>\nN\n</niche_profile>', blueprint: '<blueprint>\nB\n</blueprint>',
    title: 'What to expect at your first beginner yoga class in Santa Fe', seed_keyword: 'beginner yoga classes santa fe', language: 'English (US)', post_size: 'small' as const,
    business_name: 'Casa Luz Yoga', reach: 'local', proof_level: 'standard', target_town: 'Santa Fe', featured_service: 'Beginner series', business_description: 'Small yoga studio.',
    stand_out: 'A 20-minute one-on-one.', proof: 'Teaching since 2011.', tone: 'Friendly', point_of_view: 'i' as const, cta: { text: 'Book a beginner series', url: 'https://example.com/beginners' },
    post_answers: [{ question: 'Q?', answer: 'A.' }], anything_else: 'Parking is free on weekends.',
    research: { facts: [{ token: 'S1', claim: 'c', scope: 'general' as const, conflict: false, source: {} as any }], follow_up_questions: [], local_conditions: [{ token: 'S10', claim: 'l', source: {} as any }], notes: '', sources: {}, dropped: { facts: 0, questions: 0, conditions: 0 } },
  };

  test('system prompts: core, the six blocks in the Writer order, then <rules_audit>; identical every time; hashes pinned', () => {
    const c = buildCleanupSystem();
    const r = buildRepairSystem();
    assert.equal(c, [CANONICAL_BLOCKS['P5.system'].text, ...blocks, `<rules_audit>\n${CANONICAL_BLOCKS['R.audit'].text}\n</rules_audit>`].join('\n\n'));
    assert.equal(r, [CANONICAL_BLOCKS['P6.system'].text, ...blocks, `<rules_audit>\n${CANONICAL_BLOCKS['R.audit'].text}\n</rules_audit>`].join('\n\n'));
    assert.equal(c, buildCleanupSystem(), 'identical for every article (prompt cache)');
    assert.equal(sha(c), CLEANUP_SYSTEM_SHA);
    assert.equal(sha(r), REPAIR_SYSTEM_SHA);
  });

  test('Cleanup user message: P5.data tags in order, answers with IDs, task line last; no audience data', () => {
    const template = CANONICAL_BLOCKS['P5.data'].text;
    const u = buildCleanupUserMessage({ ...DATA, writerJson: { facts_used: [] }, article: '<p>x</p>' });
    const masked = u.replace(/<article>\n[\s\S]*?\n<\/article>/, '<article>...</article>'); // the article HTML is not a data tag
    assert.match(u, /<article>\n<p>x<\/p>\n<\/article>/);
    assert.deepEqual(topTags(masked), topTags(template));
    assert.deepEqual(childTags(u, 'post_answers'), ['answer']);
    assert.match(u, /<answer id="O1">Question: Q\? Answer: A\.<\/answer>/);
    assert.equal(lastLine(u), lastLine(template));
    assert.doesNotMatch(u, /<searcher_profile>|<ideal_client>|<ranking_headings>/);
    noBlankTags(u, 'cleanup');
  });

  test('Repair user message: P6.data tags in order (no <writer_json>), <audit> and <failures> with check and place', () => {
    const template = CANONICAL_BLOCKS['P6.data'].text;
    const u = buildRepairUserMessage({ ...DATA, audit: { claims_removed: ['x'], claims_unresolved: [], general_allowed: [], owner_answers_used: [], swap_test: { pass: false, reason: 'r' }, structure_issues: [] }, failures: [{ check: 'T7', where: 'section 2, paragraph 3', reason: '"robust" over its limit' }], article: '<p>x</p>' });
    assert.deepEqual(topTags(u.replace(/<article>\n[\s\S]*?\n<\/article>/, '<article>...</article>')), topTags(template));
    assert.doesNotMatch(u, /<writer_json>|<searcher_profile>|<ideal_client>/);
    assert.match(u, /<failures>\n {2}<failure check="T7" where="section 2, paragraph 3">"robust" over its limit<\/failure>\n<\/failures>/);
    assert.equal(lastLine(u), lastLine(template));
  });

  test('DC2: <proof> reaches Planner, Writer, Cleanup and Repair; <ranking_headings> only the Planner', () => {
    for (const id of ['P3.data', 'P4.user', 'P5.data', 'P6.data'] as const) assert.match(CANONICAL_BLOCKS[id].text, /<proof>/, id);
    for (const id of ['P1.data', 'P2.input'] as const) assert.doesNotMatch(CANONICAL_BLOCKS[id].text, /<proof>/, id);
    assert.match(CANONICAL_BLOCKS['P3.data'].text, /<ranking_headings>/);
    for (const id of ['P1.data', 'P2.input', 'P4.user', 'P5.data', 'P6.data'] as const) assert.doesNotMatch(CANONICAL_BLOCKS[id].text, /<ranking_headings>/, id);
    assert.match(CANONICAL_BLOCKS['P5.data'].text, /<writer_json>/);
    assert.doesNotMatch(CANONICAL_BLOCKS['P6.data'].text, /<writer_json>/);
  });
});
