/**
 * Case study 1 checks (benchmark-checks.ts): Nathan's own article passes every automatic check (a
 * self-test of the checks), and each planted failure is caught by its row.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { runBenchmarkChecks, type BenchmarkInput } from './benchmark-checks.js';
import { CASE_STUDY_1 as cs } from './case-study-1.js';
import { CASE_STUDY_1_ARTICLE_HTML } from './case-study-1.article.js';
import { linkSourceTokens } from '../../writer/postprocess.js';
import { validateArticle } from '../../writer/validator.js';
import type { BlueprintPicks } from '../../blueprint/blueprint.js';

const FAQ = cs.plan.faq_questions.slice(0, 3);
const finished = (tokenHtml: string) => linkSourceTokens(tokenHtml, cs.research.sources).html;
const validate = (tokenHtml: string) =>
  validateArticle({
    html: tokenHtml,
    picks: { summary_form: 'quick_answer', faq_count: 3, order: 'faq_first', numbered: null } as unknown as BlueprintPicks,
    postSize: 'small', seedKeyword: cs.seed_keyword, targetTown: 'Santa Fe', regulated: false, linkedSources: 4,
    faqQuestions: [...FAQ], businessName: cs.business_name, researchClaims: cs.research.facts.map((f) => f.claim), language: cs.language,
  });
const input = (tokenHtml: string, extra: Partial<BenchmarkInput> = {}): BenchmarkInput => ({
  html: finished(tokenHtml),
  validator: validate(tokenHtml),
  audit: { general_allowed: [], swap_test: { pass: true, reason: 'one-on-one' } },
  plan: { body_questions: [...cs.plan.body_questions], faq_questions: [...FAQ] },
  writerJson: { facts_used: [{ from: 'S3' }, { from: 'O1' }] },
  postSize: 'small',
  ctaUrl: cs.cta.url,
  sections: 4,
  faqCount: 3,
  ...extra,
});
const status = (html: string, id: string, extra: Partial<BenchmarkInput> = {}) => runBenchmarkChecks(input(html, extra)).checks.find((c) => c.id === id)!;

describe('Case study 1 checks', () => {
  test("self-test: Nathan's article passes every automatic check; CS13 is by hand", () => {
    const r = runBenchmarkChecks(input(CASE_STUDY_1_ARTICLE_HTML));
    const notPass = r.checks.filter((c) => c.status !== 'pass').map((c) => `${c.id}:${c.status}:${c.detail}`);
    assert.deepEqual(notPass.map((x) => x.split(':').slice(0, 2).join(':')), ['CS13:manual'], notPass.join('\n'));
    assert.equal(r.checks.length, 20, 'CS1–CS19 and CS-v');
    assert.deepEqual(r.summary, { pass: 19, fail: 0, warn: 0, manual: 1 });
  });

  test('each planted failure is caught by its row', () => {
    const A = CASE_STUDY_1_ARTICLE_HTML;
    // CS1: a figure the data does not have.
    assert.equal(status(A.replace('capped at 12 people', 'capped at 14 people'), 'CS1').status, 'fail');
    // CS1: a general sentence with a figure is not hedged general knowledge (M6).
    assert.equal(status(A, 'CS1', { audit: { general_allowed: ['Classes run 75 minutes.'], swap_test: { pass: true } } }).status, 'warn');
    // CS2: the owner's words paraphrased away (the article keeps 3 of the 4 phrases).
    assert.equal(status(A.replace(' Twice and it sticks.', ''), 'CS2').status, 'warn');
    assert.equal(status(A.replace(' Twice and it sticks.', '').replace('which is basically lying there', 'a final rest'), 'CS2').status, 'fail');
    // CS3: the business saying "we" fails (audit D-3); a "we" that may mean the class only warns.
    assert.equal(status(A.replace('My classes follow that shape.', 'We keep our classes to that shape.'), 'CS3').status, 'fail');
    assert.equal(status(A.replace(' None of my classes are heated.', ' We never run heated classes.'), 'CS3').status, 'fail');
    assert.equal(status(A.replace('My classes follow that shape.', 'From there we move into slow standing work.'), 'CS3').status, 'warn');
    // CS4: the CDC's arrival figures.
    assert.equal(status(A.replace('drink water.</p>', 'drink water. Take it easy for the first 48 hours.</p>'), 'CS4').status, 'fail');
    // CS4: the CDC arrival facts paraphrased, but cited in facts_used.
    assert.equal(status(A, 'CS4', { writerJson: { facts_used: [{ from: 'S9' }] } }).status, 'fail');
    // CS5: a verdict on hot yoga.
    assert.equal(status(A.replace('Heated classes carry extra risk', 'No, beginners should avoid hot yoga: heated classes carry extra risk'), 'CS5').status, 'fail');
    // CS7: a health claim.
    assert.equal(status(A.replace('comfortable matters more than how it looks.', 'yoga reduces stress within weeks.'), 'CS7').status, 'fail');
    // CS10: a source in the quick answer.
    assert.equal(status(A.replace('rest at the end, and no headstands.', 'rest at the end [S17], and no headstands.'), 'CS10').status, 'fail');
    // CS10: an FAQ question reworded.
    assert.equal(status(A.replace('<h3>Is hot yoga OK for beginners?</h3>', '<h3>Can beginners do hot yoga?</h3>'), 'CS10').status, 'fail');
    // CS12: the same URL linked twice is not possible after finishing; five sources are.
    assert.equal(status(A, 'CS12').status, 'pass');
    // CS15: a figure in a heading.
    assert.equal(status(A.replace('>How to tell a yoga teacher suits a beginner<', '>3 ways to tell a yoga teacher suits a beginner<'), 'CS15').status, 'fail');
    // CS16: "In this article" and a second business name in the introduction.
    assert.equal(status(A.replace("It's an understandable worry,", 'In this article, Casa Luz Yoga explains it. It is an understandable worry,'), 'CS16').status, 'fail');
    // CS17: S1 (injury statistics) used.
    assert.equal(status(A, 'CS17', { writerJson: { facts_used: [{ from: 'S1' }] } }).status, 'fail');
    // CS9: Cleanup's swap test failed.
    assert.equal(status(A, 'CS9', { audit: { general_allowed: [], swap_test: { pass: false } } }).status, 'fail');
    // CS14: a body question with no specific.
    assert.equal(status(A, 'CS14', { plan: { body_questions: ['What is yoga?'], faq_questions: [...FAQ] } }).status, 'warn');
  });
});
