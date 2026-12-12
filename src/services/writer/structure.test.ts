import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fixStructure } from './structure.js';
import { splitSections } from './postprocess.js';

const INTRO = '<p>Water heater repair, plainly.</p>';
const QA = '<h2 data-iseo="quick-answer">Cost at a glance</h2><p>Most repairs run $150 to $700.</p>';
const body = (h: string) => `<h2 data-iseo="body">${h}</h2><p>About ${h}.</p>`;
const faq = (...qs: string[]) => `<h2 data-iseo="faq">Common worries</h2>${qs.map((q) => `<h3>${q}</h3><p>Answer to ${q}</p><p>More.</p>`).join('')}`;
const CLOSING = '<h2 data-iseo="closing">Book a visit</h2><p>Call us.</p>';
const PICKS = { summary_form: 'quick_answer', takeaway_points: null, faq_count: 2, order: 'faq_first' } as const;
const GOOD = INTRO + QA + body('Parts') + body('Labor') + faq('Is it safe?', 'Is it quick?') + CLOSING;
const kinds = (html: string) => splitSections(html).sections.map((s) => s.kind).join(',');

describe('fixStructure', () => {
  test('a planned structure is left alone, byte for byte', () => {
    assert.deepEqual(fixStructure(GOOD, PICKS), { html: GOOD, changes: [] });
    assert.deepEqual(fixStructure('<p>No sections.</p>', PICKS), { html: '<p>No sections.</p>', changes: [] });
  });

  test('untagged sections get the value their place implies', () => {
    const bare = GOOD.replace(/ data-iseo="[^"]*"/g, '');
    assert.equal(kinds(fixStructure(bare, PICKS).html), 'quick-answer,body,body,faq,closing');
    assert.equal(fixStructure(bare, PICKS).html, GOOD);
    assert.equal(kinds(fixStructure(GOOD.replace('data-iseo="body">Parts', '>Parts'), PICKS).html), 'quick-answer,body,body,faq,closing');
  });

  test('the summary goes first, a second one goes', () => {
    const late = INTRO + body('Parts') + QA + body('Labor') + faq('Is it safe?', 'Is it quick?') + CLOSING;
    assert.equal(fixStructure(late, PICKS).html, GOOD);
    const two = GOOD.replace(CLOSING, '<h2 data-iseo="takeaways">Key takeaways: repair</h2><ul><li>One</li></ul>' + CLOSING);
    assert.equal(fixStructure(two, PICKS).html, GOOD);
  });

  test('the FAQ: extra questions go (unplanned first, with their whole answers), an unplanned FAQ goes, two become one', () => {
    const extra = GOOD.replace('<h3>Is it quick?', '<h3>Anything else?</h3><p>No.</p><p>Really.</p><h3>Is it quick?');
    assert.equal(fixStructure(extra, PICKS, ['Is it safe', 'Is it quick?']).html, GOOD);
    const r = fixStructure(extra, PICKS, []);
    assert.match(r.html, /Is it safe\?.*Anything else\?/);
    assert.doesNotMatch(r.html, /Is it quick\?/, 'nothing known about the plan: the last goes');
    assert.equal(kinds(fixStructure(GOOD, { ...PICKS, faq_count: 0 }).html), 'quick-answer,body,body,closing');
    const split = INTRO + QA + body('Parts') + faq('Is it safe?') + body('Labor') + faq('Is it quick?') + CLOSING;
    assert.equal(fixStructure(split, PICKS).html, GOOD);
  });

  test('too few of anything is left for the Writer', () => {
    const short = INTRO + QA + body('Parts') + faq('Is it safe?') + CLOSING;
    assert.deepEqual(fixStructure(short, PICKS).changes, []);
    const none = INTRO + QA + body('Parts') + CLOSING;
    assert.deepEqual(fixStructure(none, PICKS).changes, []);
  });

  test('takeaways over the plan are cut', () => {
    const take = (n: number) => `<h2 data-iseo="takeaways">Key takeaways: repair</h2><ul>${Array.from({ length: n }, (_, i) => `<li>Point ${i}</li>`).join('')}</ul>`;
    const p = { ...PICKS, summary_form: 'takeaways', takeaway_points: 3 } as const;
    assert.equal(fixStructure(GOOD.replace(QA, take(5)), p).html, GOOD.replace(QA, take(3)));
    assert.deepEqual(fixStructure(GOOD.replace(QA, take(3)), p).changes, []);
  });

  test('the last two sections, both orders; an earlier closing becomes body text', () => {
    const swapped = INTRO + QA + body('Parts') + body('Labor') + CLOSING + faq('Is it safe?', 'Is it quick?');
    assert.equal(fixStructure(swapped, PICKS).html, GOOD);
    assert.equal(fixStructure(GOOD, { ...PICKS, order: 'closing_first' as never }).html, swapped);
    const two = GOOD.replace(body('Labor'), '<h2 data-iseo="closing">Labor</h2><p>About Labor.</p>');
    assert.equal(kinds(fixStructure(two, PICKS).html), 'quick-answer,body,body,faq,closing');
  });
});
