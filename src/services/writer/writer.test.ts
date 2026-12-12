import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { assertSameText, docBlock, repoDocBlocks } from '../content-v3/doc-blocks.js';
import {
  RULES_FORMATTING_V1,
  RULES_HUMAN_STYLE_V1,
  RULES_LOCAL_SEO_V1,
  RULES_NO_INVENTION_V1,
  RULES_READER_FIRST_V1,
  RULES_SEO_V1,
  WRITER_CORE_V2,
  buildWriterSystem,
} from './prompt.js';
import { buildWriterUserMessage } from './user-message.js';
import {
  addTableOfContents,
  extractFaq,
  headingsOf,
  insertDisclaimer,
  linkSourceTokens,
  parseWriterOutput,
  sanitizeArticle,
  finalSanitize,
  splitSections,
  WRITER_MARKER,
} from './postprocess.js';
import { countWords, isFixedLabel, keywordInFirstWords, validateArticle } from './validator.js';
import { finalProofLevel, generateArticleV3, rangeDistance, repairTargetFactor, skipSecondRun, writerPromptLabel, type ArticleV3Input } from './article.js';
import { buildBlueprint, mulberry32, type BlueprintPicks } from '../blueprint/blueprint.js';
import type { ProviderCall } from '../model-call.js';
import type { MappedResearch } from '../research/research.service.js';

// ---------------------------------------------------------------- fixtures

const words = (n: number, w = 'water heater detail') => Array.from({ length: Math.ceil(n / w.split(' ').length) }, () => w).join(' ').split(' ').slice(0, n).join(' ');

/** A valid article for the picks: intro, summary, body sections, FAQ and closing in order. */
function article(p: BlueprintPicks, opts: { faq: string[]; keyword?: string; bodyWords?: number; tokens?: string[]; extra?: string } = { faq: [] }): string {
  const kw = opts.keyword ?? 'water heater repair cost';
  const intro = `<p>Water heater repair cost in Española depends on the part that failed. ${kw} questions come up every winter.</p><p>${words(40)}</p>`;
  const summary =
    p.summary_form === 'quick_answer'
      ? `<h2 data-iseo="quick-answer">What a water heater repair costs in Española</h2><p>${words(50)}</p>`
      : `<h2 data-iseo="takeaways">Key takeaways: water heater repair prices</h2><ul>${Array.from({ length: p.takeaway_points ?? 4 }, (_, i) => `<li>Point ${i} ${words(12)}</li>`).join('')}</ul>`;
  const sections = p.numbered && p.numbered.grouping === 'h2_items' ? p.numbered.items : p.sections;
  const firsts = ['Thermostat', 'Element', 'Anode', 'Valve', 'Tank', 'Burner', 'Pilot', 'Sediment', 'Permit', 'Venting', 'Pressure', 'Leak', 'Flue', 'Drain', 'Gas'];
  const tokens = opts.tokens ?? [];
  const body = Array.from({ length: sections }, (_, i) => `<h2 data-iseo="body">${firsts[i]} repairs and what they involve</h2><p>${words(opts.bodyWords ?? Math.max(130, Math.round((p.word_targets[i] ?? 200))))}${tokens[i] ? ` [${tokens[i]}]` : ''}</p>`).join('');
  const faq = opts.faq.length ? `<h2 data-iseo="faq">Common questions about water heater repairs</h2>${opts.faq.map((q) => `<h3>${q}</h3><p>${words(30)}</p>`).join('')}` : '';
  const closing = `<h2 data-iseo="closing">Book a water heater repair in Española</h2><p>${words(40)}</p>`;
  const last = p.order === 'faq_first' ? faq + closing : closing + faq;
  return intro + summary + body + (opts.extra ?? '') + last;
}

const PLAN = {
  article_type: 'cost' as const,
  type_reason: '',
  post_size: 'medium' as const,
  size_reason: '',
  body_questions: ['What does a repair cost?', 'What drives the price?', 'Repair or replace?', 'How to avoid overpaying?', 'Do I need a permit?', 'How long does it take?'],
  faq_questions: ['Is it worth repairing an old heater?', 'How long do tanks last?', 'Can I fix it myself?', 'Who should I call?'],
  searcher_profile: { situation: 'No hot water', main_concern: 'price', desired_outcome: 'hot water back', readiness: 'comparing' as const, their_words: ['no hot water', 'leaking'], reassurance: 'most fixes are quick' },
  ideal_client_gap: '',
  owner_questions: [],
  regulated_topic: false,
  regulated_reason: '',
  demand_notes: null,
  overlap: null,
};

const RESEARCH: MappedResearch = {
  facts: [
    { token: 'S1', claim: 'Repairs run $150 to $700.', scope: 'national', conflict: false, source: { url: 'https://www.energy.gov/a', title: 'a', date: null } },
    { token: 'S2', claim: 'Tanks last 8 to 12 years.', scope: 'general', conflict: false, source: { url: 'https://extension.nmsu.edu/b', title: 'b', date: null } },
    { token: 'S3', claim: 'Permits are required.', scope: 'state', conflict: false, source: { url: 'https://nm.gov/c', title: 'c', date: null } },
  ],
  follow_up_questions: [],
  local_conditions: [{ token: 'S4', claim: 'Hard water is common.', source: { url: 'https://espanola.gov/d', title: 'd', date: null } }],
  notes: '',
  sources: {
    S1: { url: 'https://www.energy.gov/a', title: 'a', date: null },
    S2: { url: 'https://extension.nmsu.edu/b', title: 'b', date: null },
    S3: { url: 'https://nm.gov/c', title: 'c', date: null },
    S4: { url: 'https://espanola.gov/d', title: 'd', date: null },
  },
  dropped: { facts: 0, questions: 0, conditions: 0 },
};

// ---------------------------------------------------------------- prompts

describe('Writer prompt texts = the doc (WR1)', () => {
  const b = repoDocBlocks();
  test('core and the six rules blocks, byte for byte', () => {
    assertSameText(WRITER_CORE_V2, docBlock(b, 'PROMPT 4 · Writer (#10), part 1: core', 'System prompt: core'), 'WRITER_CORE_V2');
    assertSameText(RULES_SEO_V1, docBlock(b, 'Writer part 4: SEO rules blocks', '`<rules_seo>`'), 'RULES_SEO_V1');
    assertSameText(RULES_LOCAL_SEO_V1, docBlock(b, 'Writer part 4: SEO rules blocks', '`<rules_local_seo>`'), 'RULES_LOCAL_SEO_V1');
    assertSameText(RULES_NO_INVENTION_V1, docBlock(b, 'Writer part 5: Shared rules blocks', '`<rules_no_invention>`'), 'RULES_NO_INVENTION_V1');
    assertSameText(RULES_READER_FIRST_V1, docBlock(b, 'Writer part 5: Shared rules blocks', '`<rules_reader_first>`'), 'RULES_READER_FIRST_V1');
    assertSameText(RULES_HUMAN_STYLE_V1, docBlock(b, 'Writer part 5: Shared rules blocks', '`<rules_human_style>`'), 'RULES_HUMAN_STYLE_V1');
    assertSameText(RULES_FORMATTING_V1, docBlock(b, 'Writer part 5: Shared rules blocks', '`<rules_formatting>`'), 'RULES_FORMATTING_V1');
  });

  test('system = core, then the shared blocks, then the two SEO blocks, each in its tag (Q-A)', () => {
    const s = buildWriterSystem();
    assert.ok(s.startsWith(WRITER_CORE_V2));
    const order = ['rules_no_invention', 'rules_reader_first', 'rules_human_style', 'rules_formatting', 'rules_seo', 'rules_local_seo'];
    let at = 0;
    for (const name of order) {
      const i = s.indexOf(`<${name}>\n`, at);
      assert.ok(i > at, name);
      assert.ok(s.indexOf(`\n</${name}>`, i) > i, `${name} closed`);
      at = i;
    }
    assert.ok(buildWriterSystem({ rules_seo: 'EDITED' }).includes('<rules_seo>\nEDITED\n</rules_seo>'));
  });

  test('the user message follows the doc template order; empty tags left out', () => {
    const u = buildWriterUserMessage({
      nicheProfile: '<niche_profile>\nNP\n</niche_profile>',
      blueprint: '<blueprint>\nBP\n</blueprint>',
      recentHeadings: '',
      title: 'T',
      seed_keyword: 'k',
      language: 'US English',
      post_size: 'medium',
      business_name: 'Acme Plumbing',
      reach: 'local',
      target_town: 'Española',
      tone: 'friendly',
      point_of_view: 'we',
      cta: { text: 'Book a visit', url: 'https://acme.example/book' },
      post_answers: [{ question: 'Typical cost?', answer: 'About $300 with parts.' }],
      searcher_profile: PLAN.searcher_profile,
      research: RESEARCH,
    });
    const order = ['<niche_profile>', '<blueprint>', '<title>T</title>', '<seed_keyword>', '<language>', '<post_size>medium: 1200 to 2400 words</post_size>', '<business_name>', '<reach>', '<target_town>', '<tone>', '<point_of_view>we / our</point_of_view>', '<cta url="https://acme.example/book">Book a visit</cta>', '<post_answers>', '<answer id="O1">Question: Typical cost? Answer: About $300 with parts.</answer>', '<searcher_profile>', '<their_words>no hot water; leaking</their_words>', '<research>', '<fact id="S1" scope="national">', '<local_conditions>', '<condition id="S4">', 'Write the article.'];
    let at = 0;
    for (const part of order) {
      const i = u.indexOf(part, at);
      assert.ok(i >= at, `missing or out of order: ${part}`);
      at = i;
    }
    assert.doesNotMatch(u, /<recent_headings>|<stand_out>|<anything_else>|<follow_up_questions>/);
  });
});

// ---------------------------------------------------------------- post-processing

describe('parse, sanitize, link, TOC, disclaimer, FAQ', () => {
  test('parseWriterOutput: marker + JSON; missing marker, short article and bad JSON throw', () => {
    const body = `<p>${words(80)}</p>`;
    const r = parseWriterOutput(`${body}\n${WRITER_MARKER}\n{"facts_used":[{"claim":"x","from":"S1"}],"claims_to_check":[],"items_delivered":null}`);
    assert.equal(r.html, body);
    assert.equal(r.json.facts_used[0].from, 'S1');
    assert.throws(() => parseWriterOutput(body), /marker/);
    assert.throws(() => parseWriterOutput(`<p>short</p>\n${WRITER_MARKER}\n{}`), /too short/);
    assert.throws(() => parseWriterOutput(`${body}\n${WRITER_MARKER}\nnot json`), /unreadable/);
    assert.equal(parseWriterOutput(`${body}\n${WRITER_MARKER}\n\`\`\`json\n{"facts_used":[],"claims_to_check":[],"items_delivered":7}\n\`\`\``).json.items_delivered, 7);
  });

  test('WR4 strict: text before the article, `{}` or a missing key is a failed attempt', () => {
    const body = `<p>${words(80)}</p>`;
    const json = '{"facts_used":[],"claims_to_check":[],"items_delivered":null}';
    assert.throws(() => parseWriterOutput(`Here is your article:\n${body}\n${WRITER_MARKER}\n${json}`), /text before the article/);
    assert.throws(() => parseWriterOutput(`${body}\n${WRITER_MARKER}\n{}`), /incomplete writer JSON: facts_used, claims_to_check, items_delivered/);
    assert.throws(() => parseWriterOutput(`${body}\n${WRITER_MARKER}\n{"facts_used":[],"claims_to_check":[]}`), /items_delivered/);
    assert.equal(parseWriterOutput(`\n  ${body}\n${WRITER_MARKER}\n${json}`).html, body, 'leading whitespace is not text');
  });

  test('sanitizer keeps only the allowlist (WR10); the only link kept is the CTA (B-4)', () => {
    const input = '```html\n<h1>T</h1><div><p class="a" style="b">x <b>y</b> <i>z</i></p></div><h2 data-iseo="body" id="q">H</h2><h2 data-iseo="bogus">H2</h2><h4>sub</h4><script>bad()</script><hr><a href="javascript:x">j</a><a href="tel:+1505">call</a><!-- note -->\n```';
    const { html } = sanitizeArticle(input, { ctaUrl: 'tel:+1505' });
    assert.equal(html, '<h2>T</h2><p>x <strong>y</strong> <em>z</em></p><h2 data-iseo="body">H</h2><h2>H2</h2><h3>sub</h3>j<a href="tel:+1505">call</a>');
    // Without that CTA, the model's link loses its <a> (text kept); comments never survive.
    assert.equal(sanitizeArticle(input).html, '<h2>T</h2><p>x <strong>y</strong> <em>z</em></p><h2 data-iseo="body">H</h2><h2>H2</h2><h3>sub</h3>jcall');
  });

  test('L4: curly quotes become straight in the text only; a CTA link with them keeps its href', () => {
    const cta = 'mailto:info@acme.example?subject=“Quote”';
    const { html } = sanitizeArticle(`<p>We’re “fast” — <a href="${cta}">email us</a>.</p>`, { ctaUrl: cta });
    assert.match(html, /<p>We're "fast"/);
    assert.match(html, /href="mailto:info@acme\.example\?subject=/);
    assert.doesNotMatch(html, /subject="Quote"/, 'no straight quote inside the attribute');
  });

  test('B-4: links the model invents are unwrapped; the CTA is kept in its normalized form', () => {
    const cta = 'https://acme.example/book';
    const { html } = sanitizeArticle('<p>Book <a href="https://acme.example/book">here</a> or see <a href="https://competitor.example/">them</a> or <a href="mailto:x@y.z">mail</a>.</p>', { ctaUrl: cta });
    assert.equal(html, '<p>Book <a href="https://acme.example/book">here</a> or see them or mail.</p>');
  });

  test('B-4/WR7: token lists in any case; hostile source URLs never become links; leftovers stripped', () => {
    const sources = {
      S1: { url: 'https://www.energy.gov/a', title: 'a', date: null },
      S2: { url: 'https://extension.nmsu.edu/b', title: 'b', date: null },
      S3: { url: 'javascript:alert(1)', title: 'c', date: null },
      S4: { url: 'https://x.example/"><script>alert(1)</script>', title: 'd', date: null },
    };
    const { html, report } = linkSourceTokens('<p>Costs vary [S1, S2]. Bad [s3]. Odd [S4]. Stray [S9 x].</p>', sources);
    assert.match(html, /\(<a href="https:\/\/www\.energy\.gov\/a" target="_blank" rel="noopener">energy\.gov<\/a>, <a href="https:\/\/extension\.nmsu\.edu\/b"/);
    assert.doesNotMatch(html, /\[[Ss]\d/, 'no token text left');
    assert.doesNotMatch(html, /<script|javascript:/i);
    // S4's URL is normalized by the URL parser: its quote and angle brackets are percent-encoded.
    assert.match(html, /href="https:\/\/x\.example\/%22%3E%3Cscript%3Ealert\(1\)%3C\/script%3E"/);
    assert.deepEqual(report.unknown, ['S3']);
    assert.equal(report.leftovers, 1);
  });

  test('B-4: the final pass keeps the TOC, the disclaimer, the CTA and linked sources — nothing else', () => {
    const html =
      '<p>Intro <a href="https://evil.example/">x</a></p><nav class="iseo-toc" aria-label="Contents" onclick="bad()"><ul><li><a href="#costs">Costs</a></li><li><a href="javascript:x">J</a></li></ul></nav>' +
      '<h2 data-iseo="body" id="costs" style="x">Costs</h2><p>See (<a href="https://www.energy.gov/a" target="_blank" rel="noopener">energy.gov</a>).</p>' +
      '<p class="iseo-disclaimer"><em>General information.</em></p><p class="other">Call <a href="tel:+1505">us</a></p><img src="x">';
    const out = finalSanitize(html, { ctaUrl: 'tel:+1505', sourceUrls: ['https://www.energy.gov/a'] });
    assert.equal(
      out,
      '<p>Intro x</p><nav class="iseo-toc" aria-label="Contents"><ul><li><a href="#costs">Costs</a></li><li>J</li></ul></nav>' +
        '<h2 data-iseo="body" id="costs">Costs</h2><p>See (<a href="https://www.energy.gov/a" target="_blank" rel="noopener">energy.gov</a>).</p>' +
        '<p class="iseo-disclaimer"><em>General information.</em></p><p>Call <a href="tel:+1505">us</a></p>',
    );
  });

  test('TOC entries show the heading text once escaped ("Pros &amp; cons", not "&amp;amp;")', () => {
    const out = addTableOfContents('<p>i</p><h2 data-iseo="body">Pros &amp; cons</h2><p>a</p><h2 data-iseo="closing">Next</h2><p>b</p>', { include: true });
    assert.match(out, /<li><a href="#pros-cons">Pros &amp; cons<\/a><\/li>/);
    assert.doesNotMatch(out, /&amp;amp;/);
  });

  test('tokens: first use of up to 4 sources linked, repeats and extras removed, unknown logged, none in headings', () => {
    const src = { ...RESEARCH.sources, S5: { url: 'https://e.com/5', title: '', date: null } };
    const { html, report } = linkSourceTokens('<h2 data-iseo="body">Costs [S1]</h2><p>A [S1]. B [S2]. A again [S1]. C [S3]. D [S4]. E [S5]. F [S9].</p>', src);
    assert.equal(report.linked.length, 4);
    assert.deepEqual(report.unknown, ['S9']);
    assert.match(html, /<h2 data-iseo="body">Costs<\/h2>/);
    assert.match(html, /A \(<a href="https:\/\/www\.energy\.gov\/a" target="_blank" rel="noopener">energy\.gov<\/a>\)\. B/);
    assert.match(html, /A again\. C/);
    assert.match(html, /E\. F\./);
    assert.doesNotMatch(html, /\[S\d\]/);
  });

  test('TOC (C3): a nav after the summary, ids on the h2s; omitted when not picked', () => {
    const p = buildBlueprint({ articleType: 'cost', postSize: 'medium', title: 't', reach: 'local', bodyQuestions: PLAN.body_questions, faqQuestions: PLAN.faq_questions, firmest: 'direct', priceAvailable: true, businessSupplied: true, rng: mulberry32(1) }).picks;
    const a = article(p, { faq: PLAN.faq_questions });
    const withToc = addTableOfContents(a, { include: true });
    const { sections } = splitSections(withToc);
    assert.ok(/^<h2[^>]* id="[a-z0-9-]+"/.test(sections[0].html));
    const summaryEnd = withToc.indexOf('<nav class="iseo-toc"');
    assert.ok(summaryEnd > withToc.indexOf(sections[0].heading) && summaryEnd < withToc.indexOf('data-iseo="body"'));
    assert.doesNotMatch(addTableOfContents(a, { include: false }), /iseo-toc/);
  });

  test('disclaimer (G4): before the last two sections; never with an empty text', () => {
    const html = '<p>i</p><h2 data-iseo="body">B</h2><p>b</p><h2 data-iseo="faq">F</h2><p>f</p><h2 data-iseo="closing">C</h2><p>c</p>';
    assert.equal(insertDisclaimer(html, ''), html);
    const out = insertDisclaimer(html, 'This is general information, not advice for your case.');
    assert.ok(out.indexOf('iseo-disclaimer') < out.indexOf('data-iseo="faq"') && out.indexOf('iseo-disclaimer') > out.indexOf('data-iseo="body"'));
    // WR5: with no FAQ section it goes before the closing, never before the last body section.
    const noFaq = '<p>i</p><h2 data-iseo="body">B1</h2><p>b</p><h2 data-iseo="body">B2</h2><p>b</p><h2 data-iseo="closing">C</h2><p>c</p>';
    const out2 = insertDisclaimer(noFaq, 'General information.');
    assert.ok(out2.indexOf('iseo-disclaimer') > out2.indexOf('>B2<') && out2.indexOf('iseo-disclaimer') < out2.indexOf('data-iseo="closing"'), out2);
  });

  test('B9: stored headings are the h2s and the body h3s; FAQ questions are not kept', () => {
    const html = '<p>i</p><h2 data-iseo="takeaways">Key takeaways: heaters</h2><ul><li>a</li></ul><h2 data-iseo="body">Signs</h2><h3>Rust</h3><p>x</p>' +
      '<h2 data-iseo="faq">Questions about heaters</h2><h3>How long?</h3><p>A day.</p><h2 data-iseo="closing">Book a visit</h2><p>c</p>';
    assert.deepEqual(headingsOf(html), ['Key takeaways: heaters', 'Signs', 'Rust', 'Questions about heaters', 'Book a visit']);
  });

  test('FAQ from the HTML (WR6, BUG2 server side)', () => {
    const faq = extractFaq('<h2 data-iseo="faq">Questions about heaters</h2><h3>How long?</h3><p>About a day.</p><h3>Cost?</h3><p>Varies.</p><h2 data-iseo="closing">Book</h2><p>x</p>');
    assert.deepEqual(faq, [{ question: 'How long?', answer: 'About a day.' }, { question: 'Cost?', answer: 'Varies.' }]);
  });
});

// ---------------------------------------------------------------- validator

describe('validator (V1–V9, V11)', () => {
  const picksFor = (over: Partial<Parameters<typeof buildBlueprint>[0]> = {}) =>
    buildBlueprint({ articleType: 'cost', postSize: 'medium', title: 'Water heater repair cost in Española', reach: 'local', bodyQuestions: PLAN.body_questions, faqQuestions: PLAN.faq_questions, firmest: 'direct', priceAvailable: true, businessSupplied: true, rng: mulberry32(3), ...over }).picks;
  const base = (p: BlueprintPicks, html: string, extra: Partial<Parameters<typeof validateArticle>[0]> = {}) =>
    validateArticle({ html, picks: p, postSize: 'medium', seedKeyword: 'water heater repair cost', targetTown: 'Española', regulated: false, linkedSources: 0, ...extra });

  test('a well-formed article passes', () => {
    const p = picksFor();
    const r = base(p, article(p, { faq: PLAN.faq_questions.slice(0, p.faq_count) }));
    assert.equal(r.passed, true, JSON.stringify(r.issues));
  });

  test('each structural rule fails on its own', () => {
    const p = { ...picksFor(), summary_form: 'quick_answer' as const, takeaway_points: null, takeaway_list: null, order: 'faq_first' as const };
    const good = article(p, { faq: PLAN.faq_questions.slice(0, p.faq_count) });
    const codes = (html: string, extra = {}) => base(p, html, extra).issues.filter((i) => i.severity === 'error').map((i) => i.code);
    assert.deepEqual(codes(good), []);
    assert.ok(codes(good.replace('data-iseo="closing"', '')).includes('data_iseo'));
    assert.ok(codes(good.replace(/^<p>[\s\S]*?<\/p><p>[\s\S]*?<\/p>/, '')).includes('intro'));
    assert.ok(codes(good.replace(/<h3>[^<]*<\/h3><p>[^<]*<\/p>/, '')).includes('faq_count'));
    assert.ok(codes(good.replace('Book a water heater', 'Conclusion').replace(/<h2 data-iseo="closing">[^<]*<\/h2>/, '<h2 data-iseo="closing">Conclusion</h2>')).includes('fixed_label'));
    assert.ok(codes(good.replace('as mentioned', '').replace('</p><h2 data-iseo="faq">', ' As mentioned above, check it.</p><h2 data-iseo="faq">')).includes('back_reference'));
    assert.ok(codes(good, { regulated: true, linkedSources: 2 }).includes('regulated_sources'));
    const reordered = good.replace(/(<h2 data-iseo="faq">[\s\S]*?)(<h2 data-iseo="closing">[\s\S]*$)/, '$2$1');
    assert.ok(codes(reordered).includes('last_two'));
    const shortQa = good.replace(/(<h2 data-iseo="quick-answer">[^<]*<\/h2>)<p>[^<]*<\/p>/, '$1<p>Too short.</p>');
    assert.ok(codes(shortQa).includes('quick_answer_words'));
  });

  test('takeaways heading needs the "Key takeaways:" prefix (D21) and the planned count', () => {
    const p = { ...picksFor(), summary_form: 'takeaways' as const, takeaway_points: 4 as const, takeaway_list: 'bullets' as const };
    const html = article(p, { faq: PLAN.faq_questions.slice(0, p.faq_count) });
    assert.equal(base(p, html).passed, true, JSON.stringify(base(p, html).issues));
    assert.ok(base(p, html.replace('Key takeaways: water heater repair prices', 'Water heater prices')).issues.some((i) => i.code === 'takeaways'));
    assert.ok(base({ ...p, takeaway_points: 5 }, html).issues.some((i) => i.code === 'takeaways'));
  });

  test('question headings: at most 1 in 3', () => {
    const p = picksFor();
    let html = article(p, { faq: PLAN.faq_questions.slice(0, p.faq_count) });
    html = html.replace(/(<h2 data-iseo="body">)([^<]*)(<\/h2>)/g, '$1$2?$3');
    assert.ok(base(p, html).issues.some((i) => i.code === 'question_headings'));
  });

  test('numbered titles: N items; as H2s up to N + 2 (guide + leftover, V6); the writer must report N', () => {
    const p = picksFor({ title: '6 signs your water heater is failing', titleForm: 'numbered', titleItems: 6 });
    const html = article(p, { faq: PLAN.faq_questions.slice(0, p.faq_count), keyword: 'water heater repair cost' });
    const itemIssues = (h: string, extra = {}) => base(p, h, { itemsDelivered: 6, ...extra }).issues.filter((i) => i.code === 'items_delivered');
    assert.equal(itemIssues(html).length, 0);
    assert.ok(base(p, html, { itemsDelivered: 5 }).issues.some((i) => i.code === 'items_delivered'));
    assert.match(base(p, html, { itemsDelivered: null }).issues.find((i) => i.code === 'items_delivered')!.message, /did not report/);
    const fewer = html.replace(/<h2 data-iseo="body">Thermostat[\s\S]*?(?=<h2 data-iseo="body">)/, '').replace(/<h2 data-iseo="body">Element[\s\S]*?(?=<h2 data-iseo="body">)/, '');
    assert.ok(itemIssues(fewer).length > 0);
    const extra = (n: number) => Array.from({ length: n }, (_, k) => `<h2 data-iseo="body">Extra part ${k}</h2><p>${words(40)}</p>`).join('');
    const closingAt = html.search(/<h2 data-iseo="(?:faq|closing)"/);
    const plus = (n: number) => html.slice(0, closingAt) + extra(n) + html.slice(closingAt);
    assert.equal(itemIssues(plus(2)).length, 0, 'the selection guide and one leftover section are allowed');
    assert.ok(itemIssues(plus(3)).length > 0);
  });

  test('V4: a "questions to ask" list may use questions as its item headings', () => {
    const p = picksFor({ title: '6 questions to ask a plumber', titleForm: 'numbered', titleItems: 6 });
    assert.equal(p.numbered!.kind, 'questions');
    const html = article(p, { faq: PLAN.faq_questions.slice(0, p.faq_count), keyword: 'water heater repair cost' }).replace(/(<h2 data-iseo="body">[^<]*)(<\/h2>)/g, '$1?$2');
    assert.equal(base(p, html, { itemsDelivered: 6 }).issues.filter((i) => i.code === 'question_headings').length, 0);
    const signs = picksFor({ title: '6 signs your water heater is failing', titleForm: 'numbered', titleItems: 6 });
    const html2 = article(signs, { faq: PLAN.faq_questions.slice(0, signs.faq_count), keyword: 'water heater repair cost' }).replace(/(<h2 data-iseo="body">[^<]*)(<\/h2>)/g, '$1?$2');
    assert.ok(base(signs, html2, { itemsDelivered: 6 }).issues.some((i) => i.code === 'question_headings'));
  });

  test('V9: fixed labels caught with apostrophes and extra words; "Key takeaways: …" allowed', () => {
    for (const h of ["What's next", 'What’s Next?', 'Whats next', 'FAQs', 'Frequently asked questions about tankless heaters', 'Conclusion: is it worth it?', 'Final thoughts on repair vs replace', 'Key takeaways']) {
      assert.equal(isFixedLabel(h), true, h);
    }
    for (const h of ['Key takeaways: water heater repair costs', 'Summary of costs by region', 'What next for your roof', 'Questions homeowners ask about water heaters']) {
      assert.equal(isFixedLabel(h), false, h);
    }
  });

  test('V8: common vague back-references are caught; named cross-references are not', () => {
    const p = picksFor();
    const html = article(p, { faq: PLAN.faq_questions.slice(0, p.faq_count) });
    const withPhrase = (phrase: string) => html.replace('</p>', ` ${phrase}, the tank matters.</p>`);
    for (const phrase of ['As mentioned before', 'As explained earlier', 'More on this below', 'In the next section']) {
      assert.ok(base(p, withPhrase(phrase)).issues.some((i) => i.code === 'back_reference'), phrase);
    }
    assert.equal(base(p, withPhrase('As the permit fee covered under Santa Fe permits shows')).issues.filter((i) => i.code === 'back_reference').length, 0);
  });

  test('keyword in the first 100 words: exact, or every content word (town optional)', () => {
    assert.equal(keywordInFirstWords('<p>Fixing a water heater? Repair costs vary.</p>', 'water heater repair cost'), true);
    assert.equal(keywordInFirstWords('<p>Fixing a water heater? Repair costs vary.</p>', 'water heater repair cost española', 100, 'Española'), true);
    assert.equal(keywordInFirstWords(`<p>${'filler '.repeat(120)} water heater repair cost</p>`, 'water heater repair cost'), false);
    // 10-keyword run, 14 Nov: "If your furnace won't turn on" is the closest natural wording of "furnace not turning on".
    assert.equal(keywordInFirstWords("<p>If your furnace won't turn on, start with the simplest checks.</p>", 'furnace not turning on'), true);
    assert.equal(keywordInFirstWords('<p>A furnace that is not heating needs a look.</p>', 'furnace not turning on'), false);
  });

  test('word count within the size range; warnings never fail', () => {
    const p = picksFor();
    const html = article(p, { faq: PLAN.faq_questions.slice(0, p.faq_count), bodyWords: 600 });
    assert.ok(countWords(html) > 2400);
    assert.ok(base(p, html).issues.some((i) => i.code === 'word_count'));
    const warnOnly = base(p, article(p, { faq: PLAN.faq_questions.slice(0, p.faq_count) }), { unknownTokens: ['S9'], claimsToCheck: ['x'] });
    assert.equal(warnOnly.passed, true);
    assert.equal(warnOnly.warnings, 2);
  });

  test('V7: compact HTML counts the words it shows (block boundaries are spaces)', () => {
    assert.equal(countWords('<p>one two</p><p>three</p><ul><li>four</li><li>five</li></ul><h2>six seven</h2>'), 7);
    assert.equal(countWords('<p>one two</p>\n<p>three</p>'), 3, 'spaced HTML unchanged');
    assert.equal(countWords('<p>line one<br>line two</p>'), 4);
    assert.equal(countWords('<p>a <strong>bold</strong> word</p>'), 3, 'inline tags do not split words');
  });
});

// ---------------------------------------------------------------- pipeline

function scripted(texts: Array<string | Error>): { call: ProviderCall; systems: string[]; users: string[] } {
  const state = { systems: [] as string[], users: [] as string[], i: 0, call: undefined as unknown as ProviderCall };
  state.call = async ({ system, user }) => {
    if (system.startsWith('You write SEO metadata')) {
      return { text: '{"meta_title":"Water heater repair cost in Española: what to expect","meta_description":"No hot water and a leaking tank? Here is what a water heater repair costs in Española, what drives the price, and when replacing makes more sense for you."}', usage: { input_tokens: 100, output_tokens: 50 } };
    }
    state.systems.push(system);
    state.users.push(user);
    const t = texts[Math.min(state.i++, texts.length - 1)];
    if (t instanceof Error) throw t;
    return { text: t, usage: { input_tokens: 9000, output_tokens: 3000, cache_read_input_tokens: state.i > 1 ? 7000 : 0, cache_creation_input_tokens: state.i > 1 ? 0 : 7000 } };
  };
  return state;
}

const INPUT = (over: Partial<ArticleV3Input> = {}): ArticleV3Input => ({
  title: 'Water heater repair cost in Española',
  seed_keyword: 'water heater repair cost',
  language: 'US English',
  niche: 'plumbing',
  reach: 'local',
  target_town: 'Española',
  business_name: 'Acme Plumbing',
  business_proof_level: 'standard',
  regulated_suggested: false,
  regulated_choice: null,
  plan: PLAN,
  research: RESEARCH,
  post_size: 'medium',
  point_of_view: 'we',
  tone: 'friendly',
  history: [],
  rng: mulberry32(7),
  ...over,
});

// The tests below this line exercise the rollback flow (CONTENT_V3_CLEANUP=off, CONTENT_V3_REPAIR=writer,
// the interim U1/U2); the 23 Nov chain (Cleanup → Repair) is tested with NEW_DEPS further down.
const DEPS = (call: ProviderCall, logs: string[] = []) => ({ call, writerModel: 'claude-sonnet-5', metaModel: 'claude-sonnet-5', writerTimeoutMs: 1000, metaTimeoutMs: 1000, log: (l: string) => logs.push(l), cleanupMode: 'off' as const, repairMode: 'writer' as const });

/** The article the scripted writer returns: valid for the picks the same seed will draw. */
function writerText(input: ArticleV3Input, mutate: (html: string) => string = (h) => h, bodyWords?: number): string {
  const bp = buildBlueprint({ articleType: 'cost', postSize: input.post_size, suggestedSize: PLAN.post_size, title: input.title, reach: input.reach, readiness: 'comparing', bodyQuestions: PLAN.body_questions, faqQuestions: PLAN.faq_questions, firmest: 'direct', priceAvailable: true, businessSupplied: false, history: input.history, rng: mulberry32(7) });
  const html = mutate(article(bp.picks, { faq: PLAN.faq_questions.slice(0, bp.picks.faq_count), tokens: ['S1', 'S2', 'S3', 'S1'], bodyWords }));
  return `${html}\n${WRITER_MARKER}\n{"facts_used":[{"claim":"Repairs run $150 to $700.","from":"S1"}],"claims_to_check":[],"items_delivered":null}`;
}

describe('generateArticleV3', () => {
  test('RO7: meta_on_approve skips the meta model call (meta comes on Approve Content); without it meta is written as before', async () => {
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    let metaCalls = 0;
    const s = scripted([writerText(input)]);
    const counting: ProviderCall = async (o) => { if (o.system.startsWith('You write SEO metadata')) metaCalls++; return s.call(o); };
    const r = await generateArticleV3(input, DEPS(counting));
    assert.equal(metaCalls, 0);
    assert.equal(r.meta_title, '');
    assert.equal(r.meta_description, '');
    const s2 = scripted([writerText(INPUT())]);
    let metaCalls2 = 0;
    const counting2: ProviderCall = async (o) => { if (o.system.startsWith('You write SEO metadata')) metaCalls2++; return s2.call(o); };
    const r2 = await generateArticleV3(INPUT(), DEPS(counting2));
    assert.ok(metaCalls2 >= 1);
    assert.ok(r2.meta_title.length >= 50 && r2.meta_title.length <= 60);
  });

  test('K4: keyword data never reaches the live Writer (Planner demand notes, overlap, smuggled fields)', async () => {
    const plan = { ...PLAN, demand_notes: 'seed volume 2400; related "tankless water heater cost" 1900', overlap: 'Covers post 12 "Tankless heater prices"' } as unknown as typeof PLAN; // deliberately wrong-typed: smuggled fields
    const smuggled = { keyword_data: '<keyword_data scope="national">seed | volume 2400</keyword_data>', search_volume: 2400, use_keyword_data: true, recent_posts: [{ post_id: 12, title: 'Tankless heater prices' }] };
    const input = INPUT({ plan, ...(smuggled as Partial<ArticleV3Input>) });
    const s = scripted([writerText(input)]);
    await generateArticleV3(input, DEPS(s.call));
    const sent = [...s.systems, ...s.users].join('\n');
    assert.ok(s.users.length >= 1);
    // (2400 alone is legitimate: the Medium range is "1200 to 2400 words".)
    assert.doesNotMatch(sent, /keyword_data|search_volume|demand_notes|recent_posts|volume 2400|seed volume|\b1900\b|Covers post 12|Tankless heater prices/);
    // And the Writer modules import nothing from keyword data or the Title/Planner steps' keyword code.
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts'))) {
      assert.doesNotMatch(fs.readFileSync(path.join(dir, f), 'utf8'), /from '\.\.\/keyword-data\/|keyword-data\.service|step-common\.js/, f);
    }
  });

  test('happy path: one Writer call, links, TOC, meta, FAQ, fingerprint; proof level standard', async () => {
    const input = INPUT();
    const s = scripted([writerText(input)]);
    const logs: string[] = [];
    const r = await generateArticleV3(input, DEPS(s.call, logs));
    assert.equal(s.systems.length, 1);
    assert.equal(r.validator.passed, true, JSON.stringify(r.validator.issues));
    assert.equal(r.needs_review, false);
    assert.equal(r.repaired, false);
    assert.equal(r.linked_sources.length, 3);
    assert.match(r.content, /iseo-toc/);
    assert.doesNotMatch(r.content, /\[S\d\]/);
    assert.equal(r.faq.length, r.picks.faq_count);
    assert.ok(r.meta_title.length >= 50 && r.meta_title.length <= 60, r.meta_title);
    assert.equal(r.proof_level, 'standard');
    assert.match(r.prompt_version, /^content_v3_writer@code#[0-9a-f]{8}$/);
    assert.match(logs.join('\n'), /\[content-v3\] article run=- type=cost size=medium proof=standard words=\d+ validator=pass cleanup=off repair=not_needed links=3/);
    assert.match(s.users[0], /^<niche_profile>\nNICHE: Plumbing\. PROFILE: Trades and repair\./);
    assert.match(s.users[0], /<blueprint>\nARTICLE TYPE: Cost guide\./);
  });

  test('U2: a failing article is written once more; still failing → needs_review with the report', async () => {
    const input = INPUT();
    // No closing at all (a closing that only lost its data-iseo is now put right by code).
    const bad = writerText(input, (h) => h.replace(/<h2 data-iseo="closing">.*?<\/h2><p>.*?<\/p>/s, ''));
    const s1 = scripted([bad, writerText(input)]);
    const r1 = await generateArticleV3(input, DEPS(s1.call));
    assert.equal(s1.systems.length, 2);
    assert.equal(r1.repaired, true);
    assert.equal(r1.needs_review, false);
    const s2 = scripted([bad, bad]);
    const r2 = await generateArticleV3(INPUT(), DEPS(s2.call));
    assert.equal(r2.needs_review, true);
    assert.ok(r2.validator.issues.some((i) => i.code === 'closing'));
  });

  test('A1: a too-short draft gets its second run with rescaled targets, same BODY wording', async () => {
    const input = INPUT({ post_size: 'large' });
    const text = writerText(input, (h) => h, 130); // 130 words a section: far below Large's 2,400
    const s = scripted([text, text]);
    const logs: string[] = [];
    const r = await generateArticleV3(input, { ...DEPS(s.call, logs), targetCalibration: { large: 1.6 } });
    assert.equal(s.users.length, 2);
    assert.ok(r.validator.issues.some((i) => i.code === 'word_count'), JSON.stringify(r.validator.issues));
    const body = (u: string) => (u.match(/^BODY: .*$/m) ?? [''])[0];
    assert.notEqual(body(s.users[1]), body(s.users[0]), 'new numbers');
    assert.equal(body(s.users[1]).replace(/\d+/g, '#'), body(s.users[0]).replace(/\d+/g, '#'), 'same wording');
    // Both drafts are the same text, so the final count is the first draft's: factor = 2,400 / words.
    const factor = repairTargetFactor(r.validator.word_count, 'large');
    assert.ok(factor > 1.1 && factor <= 1.6, String(factor));
    assert.ok(logs.join('\n').includes(`writing once more (U2) with targets ×${factor.toFixed(2)}`), logs.join('\n'));
    // The calibrated first run already asked for word_targets × 1.6.
    assert.deepEqual(r.picks.word_targets.length, r.picks.writer_targets.length);
  });

  test('A1 helpers: rescale factor by shortfall or overshoot; distance from the size range', () => {
    assert.equal(repairTargetFactor(1300, 'medium'), 1, 'inside the range');
    assert.equal(repairTargetFactor(1100, 'medium'), 1.1, 'a small shortfall still moves at least ×1.1');
    assert.equal(repairTargetFactor(1000, 'large'), 1.6, 'capped at ×1.6');
    assert.ok(repairTargetFactor(3000, 'medium') < 1 && repairTargetFactor(3000, 'medium') >= 0.7);
    assert.equal(rangeDistance(1300, 'medium'), 0);
    assert.equal(rangeDistance(1132, 'medium'), 68);
    assert.equal(rangeDistance(2500, 'medium'), 100);
  });

  test('A2: "regulated sources" alone, with fewer than 3 research sources, skips the second run', async () => {
    const twoSources: MappedResearch = { ...RESEARCH, sources: { S1: RESEARCH.sources.S1, S2: RESEARCH.sources.S2 } };
    const input = INPUT({ business_proof_level: 'regulated', research: twoSources });
    const s = scripted([writerText(input)]);
    const logs: string[] = [];
    const r = await generateArticleV3(input, DEPS(s.call, logs));
    assert.equal(s.users.length, 1, 'one Writer run');
    assert.equal(r.repaired, false);
    assert.equal(r.needs_review, true);
    assert.deepEqual(r.validator.issues.filter((i) => i.severity === 'error').map((i) => i.code), ['regulated_sources']);
    assert.match(logs.join('\n'), /repair skipped \(regulated sources need research: 2 source\(s\)\)/);
    // Another failure next to it still gets the second run; so does the same failure with 3+ sources.
    const report = (codes: string[]) => ({ passed: false, errors: codes.length, warnings: 0, word_count: 900, issues: codes.map((code) => ({ code, severity: 'error' as const, message: code })) });
    assert.equal(skipSecondRun(report(['regulated_sources']), 2), true);
    assert.equal(skipSecondRun(report(['regulated_sources', 'word_count']), 2), false);
    assert.equal(skipSecondRun(report(['regulated_sources']), 3), false);
  });

  test('the Writer failing 3 times throws (the route refunds)', async () => {
    const s = scripted([new Error('overloaded')]);
    await assert.rejects(generateArticleV3(INPUT(), DEPS(s.call)), /writer/);
  });

  test('WR9: the system prompt is byte-identical across articles (cacheable)', async () => {
    const a = scripted([writerText(INPUT())]);
    const b = scripted([writerText(INPUT({ title: 'Other title' }))]);
    await generateArticleV3(INPUT(), DEPS(a.call));
    await generateArticleV3(INPUT({ title: 'Other title', seed_keyword: 'tankless heater' }), DEPS(b.call)).catch(() => {});
    assert.equal(a.systems[0], b.systems[0]);
    assert.equal(writerPromptLabel(a.systems[0], {}), writerPromptLabel(b.systems[0], {}));
  });

  test('G6 final proof level: Keep / Turn off at both levels', () => {
    assert.equal(finalProofLevel('regulated', false, null), 'regulated');
    assert.equal(finalProofLevel('regulated', false, false), 'standard');
    assert.equal(finalProofLevel('standard', true, null), 'regulated');
    assert.equal(finalProofLevel('standard', true, true), 'regulated');
    assert.equal(finalProofLevel('standard', true, false), 'standard');
    assert.equal(finalProofLevel('standard', false, null), 'standard');
  });

  test('regulated: Regulated piece in the niche profile; no disclaimer while no text exists; one when it does', async () => {
    const input = INPUT({ business_proof_level: 'regulated', niche: 'dental' });
    const s = scripted([writerText(input)]);
    const r = await generateArticleV3(input, DEPS(s.call));
    assert.match(s.users[0], /PROOF LEVEL: REGULATED \(health, legal, financial, insurance\)/);
    assert.doesNotMatch(r.content, /iseo-disclaimer/);
    const s2 = scripted([writerText(input)]);
    const r2 = await generateArticleV3(INPUT({ business_proof_level: 'regulated', niche: 'dental' }), { ...DEPS(s2.call), niche: { settings: (await import('../niche-profile/niche-profile.js')).DEFAULT_NICHE_SETTINGS, disclaimers: { dental: 'This article is general information, not dental advice for your situation.' } } });
    assert.match(r2.content, /iseo-disclaimer/);
  });
});

describe('OPS2: version labels for the code-held texts', () => {
  test('the interim meta prompts and the niche profile carry a hash of their exact text', async () => {
    const { META_PROMPT_VERSION, metaFieldPromptVersion } = await import('./meta.js');
    assert.match(META_PROMPT_VERSION, /^content_v3_meta_interim@code#[0-9a-f]{8}$/);
    assert.match(metaFieldPromptVersion('meta_title'), /^content_v3_meta_interim_meta_title@code#[0-9a-f]{8}$/);
    const input = INPUT();
    const s = scripted([writerText(input)]);
    const r = await generateArticleV3(input, DEPS(s.call));
    assert.equal(r.prompt_versions.writer, r.prompt_version);
    assert.match(r.prompt_versions.niche_profile, /^content_v3_niche_profile@code#[0-9a-f]{8}$/);
    assert.match(r.prompt_versions.blueprint, /^content_v3_blueprint_pieces@code#[0-9a-f]{8}$/);
    assert.equal(r.prompt_versions.meta, META_PROMPT_VERSION);
  });

  test('prompt_sources names all seven Writer parts and where each came from', async () => {
    const input = INPUT();
    const s = scripted([writerText(input)]);
    const r = await generateArticleV3(input, {
      ...DEPS(s.call),
      writerParts: { core: { text: 'CORE FROM DB', source: 'db', dbVersion: 4 } },
    });
    assert.equal(r.prompt_sources.length, 7);
    const core = r.prompt_sources.find((p) => p.templateType === 'content_v3_system');
    assert.deepEqual({ source: core?.source, dbVersion: core?.dbVersion }, { source: 'db', dbVersion: 4 });
    assert.equal(r.prompt_sources.filter((p) => p.source === 'fallback').length, 6);
    assert.match(r.prompt_version, /@db1of7#/);
  });
});

// ---------------------------------------------------------------- 23 Nov: Cleanup (#11) → Repair (#12)
describe('23 Nov chain: Writer → Cleanup → integrity → validator → Repair → finishing', async () => {
  const { CLEANUP_CORE_V1, REPAIR_CORE_V1, RULES_AUDIT_V1 } = await import('./audit-prompts.js');
  const { AUDIT_MARKER, REPAIR_MARKER } = await import('./audit-steps.js');
  const NEW_DEPS = (call: ProviderCall, logs: string[] = []) => ({ ...DEPS(call, logs), cleanupMode: 'on' as const, repairMode: 'prompt' as const });
  const htmlOf = (writer: string) => writer.slice(0, writer.indexOf(WRITER_MARKER)).trim();
  const AUDIT_OK = { claims_removed: [], claims_unresolved: [], general_allowed: [], owner_answers_used: ['O1'], swap_test: { pass: true, reason: 'owner answer O1' }, structure_issues: [] };
  const cleanupText = (html: string, audit: object = AUDIT_OK) => `${html}\n${AUDIT_MARKER}\n${JSON.stringify(audit)}`;
  const repairText = (html: string, notFixed: object[] = []) => `${html}\n${REPAIR_MARKER}\n${JSON.stringify({ not_fixed: notFixed })}`;
  const answers = [{ question: 'Typical cost?', answer: 'Most of our repairs are a thermostat or an element.' }];

  test('happy path: Cleanup runs on the token article with its own cached system; no Repair; links deduped after', async () => {
    const input = INPUT({ meta_on_approve: true, post_answers: answers } as Partial<ArticleV3Input>);
    const w = writerText(input);
    const s = scripted([w, cleanupText(htmlOf(w))]);
    const logs: string[] = [];
    const r = await generateArticleV3(input, NEW_DEPS(s.call, logs));
    assert.equal(s.systems.length, 2, 'Writer + Cleanup');
    assert.ok(s.systems[1].startsWith(CLEANUP_CORE_V1), 'Cleanup core first');
    assert.ok(s.systems[1].endsWith(`<rules_audit>\n${RULES_AUDIT_V1}\n</rules_audit>`), '<rules_audit> last');
    assert.ok(s.systems[1].includes('<rules_no_invention>') && s.systems[1].includes('<rules_local_seo>'));
    const u = s.users[1];
    assert.match(u, /<writer_json>\{.*facts_used/);
    assert.match(u, /<article>\n<p>Water heater repair cost/);
    assert.match(u, /\[S1\]/, 'the article travels with its tokens');
    assert.match(u, /<post_answers>\n {2}<answer id="O1">/);
    assert.match(u, /<proof_level>standard<\/proof_level>/);
    assert.doesNotMatch(u, /<searcher_profile>|<ideal_client>/, 'section 15: no audience data for Cleanup');
    assert.equal(u.trimEnd().split('\n').pop(), 'Audit and repair the article.');
    assert.equal(r.cleanup.status, 'ok');
    assert.equal(r.cleanup.integrity?.ok, true);
    assert.equal(r.repair.status, 'not_needed');
    assert.deepEqual(r.owner_answers, { used: ['O1'], given: 1 });
    assert.doesNotMatch(r.content, /\[S\d\]/);
    assert.equal(r.linked_sources.length, 3);
    assert.match(logs.join('\n'), /\[content-v3\] cleanup run=- status=ok integrity=ok words=\d+->\d+ change=0%/);
    assert.match(logs.join('\n'), /cleanup=ok repair=not_needed links=3/);
  });

  test('a Cleanup that breaks a locked item (a source token) is discarded; the Writer article is kept', async () => {
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    const w = writerText(input);
    const s = scripted([w, cleanupText(htmlOf(w).replace(' [S2]', ''))]);
    const logs: string[] = [];
    const r = await generateArticleV3(input, NEW_DEPS(s.call, logs));
    assert.equal(r.cleanup.status, 'discarded');
    assert.deepEqual(r.cleanup.integrity?.broken.map((b) => b.item), ['tokens']);
    assert.match(r.content, /extension\.nmsu\.edu/, 'S2 still linked: the Writer article was kept');
    assert.match(logs.join('\n'), /cleanup run=- status=discarded integrity=broken items=\[tokens\] kept=writer/);
  });

  test('an unreadable Cleanup answer: the article is still returned (Cleanup failed, logged)', async () => {
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    const s = scripted([writerText(input), 'not an article', 'still not an article']);
    const logs: string[] = [];
    const r = await generateArticleV3(input, NEW_DEPS(s.call, logs));
    assert.equal(r.cleanup.status, 'failed');
    assert.equal(r.audit, null);
    assert.equal(r.validator.passed, true);
    assert.match(logs.join('\n'), /cleanup run=- failed: .* keeping the Writer's article/);
  });

  test('a note before the article (seen in the STOP 2 Repair probes) is dropped and logged, not a failed attempt', async () => {
    const { parseRepairOutput, parseCleanupOutput } = await import('./audit-steps.js');
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    const html = htmlOf(writerText(input));
    const note = 'Looking at the failures:\n\n1. **word_count**: I can add a detail inside an existing <p> paragraph.\n\n';
    const r = parseRepairOutput(`${note}${repairText(html)}`);
    assert.equal(r.html, html);
    assert.equal(r.preamble_chars, note.length);
    assert.equal(parseCleanupOutput(cleanupText(html)).preamble_chars, 0);
    assert.throws(() => parseRepairOutput(`I could not repair it.\n${REPAIR_MARKER}\n{"not_fixed":[]}`), /text before the article/);
    // Through the chain: the swap-test Repair still runs on its first attempt.
    const w = writerText(input);
    const s = scripted([w, cleanupText(htmlOf(w), { ...AUDIT_OK, swap_test: { pass: false, reason: 'x' } }), `${note}${repairText(htmlOf(w).replace('</p><p>', ' Most of our repairs are a thermostat or an element.</p><p>'))}`]);
    const logs: string[] = [];
    const out = await generateArticleV3({ ...input, post_answers: answers } as ArticleV3Input, NEW_DEPS(s.call, logs));
    assert.equal(s.systems.length, 3, 'no second Repair attempt');
    assert.equal(out.repair.status, 'ok');
    assert.match(logs.join('\n'), /repair run=- note before the article dropped \(\d+ chars\)/);
  });

  test('10.5: a too-short article is reported, never sent to Repair as a failure (STOP 2 probes P7, P8 padded)', async () => {
    const input = INPUT({ meta_on_approve: true, post_size: 'large' } as Partial<ArticleV3Input>);
    const w = writerText(input, (h) => h, 130); // far below Large's 2,400
    const s = scripted([w, cleanupText(htmlOf(w))]);
    const logs: string[] = [];
    const r = await generateArticleV3(input, NEW_DEPS(s.call, logs));
    assert.equal(s.systems.length, 2, 'Writer + Cleanup, no Repair');
    assert.deepEqual(r.validator.issues.filter((i) => i.severity === 'error').map((i) => i.code), ['word_count']);
    assert.equal(r.repair.status, 'skipped');
    assert.equal(r.repair.ran, false);
    assert.equal(r.repair.not_fixed.length, 1);
    assert.equal(r.repair.not_fixed[0].check, 'word_count');
    assert.match(r.repair.not_fixed[0].reason, /^\d+ words; this size needs 2400 to 3600$/);
    assert.equal(r.repair.not_fixed[0].message, 'The article is shorter or longer than its size; it was not padded or cut.');
    assert.match(logs.join('\n'), /repair run=- skipped: the article is too short .* reported, not padded \(10\.5\)/);
    // Too short AND a failed swap test: Repair runs for the swap test only; the shortfall is reported.
    const s2 = scripted([w, cleanupText(htmlOf(w), { ...AUDIT_OK, swap_test: { pass: false, reason: 'x' } }), repairText(htmlOf(w))]);
    const r2 = await generateArticleV3({ ...input, post_answers: answers } as ArticleV3Input, NEW_DEPS(s2.call));
    assert.equal(s2.systems.length, 3);
    assert.equal(r2.repair.ran, true);
    assert.ok(r2.repair.failures.some((f) => f.check === 'swap_test'));
    assert.ok(!r2.repair.failures.some((f) => f.check === 'word_count'), 'no word_count failure sent to Repair');
    assert.doesNotMatch(s2.users[2], /check="word_count"/);
    assert.deepEqual(r2.repair.not_fixed.map((x) => x.check), ['word_count'], 'still short after Repair: reported');
  });

  test('too short AND regulated with fewer than 3 sources: no Repair call (A2 after the shortfall is taken out; audit N-1)', async () => {
    const twoSources: MappedResearch = { ...RESEARCH, sources: { S1: RESEARCH.sources.S1, S2: RESEARCH.sources.S2 } };
    const input = INPUT({ meta_on_approve: true, post_size: 'large', business_proof_level: 'regulated', research: twoSources } as Partial<ArticleV3Input>);
    const w = writerText(input, (h) => h, 130);
    const s = scripted([w, cleanupText(htmlOf(w))]);
    const logs: string[] = [];
    const r = await generateArticleV3(input, NEW_DEPS(s.call, logs));
    const codes = r.validator.issues.filter((i) => i.severity === 'error').map((i) => i.code).sort();
    assert.ok(codes.includes('word_count') && codes.includes('regulated_sources'), codes.join(','));
    assert.equal(s.systems.length, 2, 'Writer + Cleanup, no Repair');
    assert.equal(r.repair.status, 'skipped');
    assert.deepEqual(r.repair.not_fixed.map((x) => x.check), ['word_count']);
    assert.match(logs.join('\n'), /repair run=- skipped: regulated sources need research \(\d source\(s\)\); the article is too short/);
  });

  test('swap test failed → Repair runs once with check="swap_test"; the repaired article is kept', async () => {
    const input = INPUT({ meta_on_approve: true, post_answers: answers } as Partial<ArticleV3Input>);
    const w = writerText(input);
    const html = htmlOf(w);
    const added = html.replace('</p><p>', ' Most of our repairs are a thermostat or an element.</p><p>');
    const s = scripted([w, cleanupText(html, { ...AUDIT_OK, owner_answers_used: [], swap_test: { pass: false, reason: 'nothing only this business could give' } }), repairText(added)]);
    const r = await generateArticleV3(input, NEW_DEPS(s.call));
    assert.equal(s.systems.length, 3);
    assert.ok(s.systems[2].startsWith(REPAIR_CORE_V1));
    assert.match(s.users[2], /<failures>\n {2}<failure check="swap_test" where="whole article">No fact only this business could give/);
    assert.match(s.users[2], /<audit>\{.*swap_test/);
    assert.doesNotMatch(s.users[2], /<writer_json>/, 'Repair gets Cleanup\'s tags without <writer_json>');
    assert.equal(s.users[2].trimEnd().split('\n').pop(), 'Repair the article.');
    assert.equal(r.repair.ran, true);
    assert.equal(r.repair.kept, 'repair');
    assert.match(r.content, /Most of our repairs are a thermostat or an element\./);
    assert.deepEqual(r.owner_answers, { used: [], given: 1 });
  });

  test('Repair reports nothing_to_add: step 4 gets the plain-words line', async () => {
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    const w = writerText(input);
    const html = htmlOf(w);
    const s = scripted([w, cleanupText(html, { ...AUDIT_OK, swap_test: { pass: false, reason: 'no business detail' } }), repairText(html, [{ check: 'swap_test', reason: 'nothing_to_add' }])]);
    const r = await generateArticleV3(input, NEW_DEPS(s.call));
    assert.deepEqual(r.repair.not_fixed.map((x) => x.message), ["Couldn't add business detail: answer the owner questions to make this article yours."]);
  });

  test('a validator failure (banned phrase) is sent to Repair with its place; the fixed version wins', async () => {
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    const w = writerText(input, (h) => h.replace('<h2 data-iseo="body">Thermostat repairs and what they involve</h2><p>', '<h2 data-iseo="body">Thermostat repairs and what they involve</h2><p>A good thermostat plays a crucial role here. '));
    const html = htmlOf(w);
    const s = scripted([w, cleanupText(html), repairText(html.replace('A good thermostat plays a crucial role here. ', 'A good thermostat keeps the water at the set heat. '))]);
    const r = await generateArticleV3(input, NEW_DEPS(s.call));
    assert.match(s.users[2], /<failure check="banned_phrase" where="section \d+ \(Thermostat repairs and what they involve\), paragraph 1">/);
    assert.equal(r.repair.kept, 'repair');
    assert.equal(r.validator.passed, true, JSON.stringify(r.validator.issues));
    assert.doesNotMatch(r.content, /plays a crucial role/);
  });

  // Repair may not add, remove or move a heading, section, list item or FAQ question, and the
  // integrity check throws its article away when it does: it must never be paid for that.
  const CLOSING = /<h2 data-iseo="closing">.*?<\/h2><p>.*?<\/p>/s;

  test('structure: what code can put right costs no extra call (closing without its tag, sections out of order, one FAQ question too many)', async () => {
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    const good = writerText(input);
    const cases: Array<[string, (h: string) => string]> = [
      ['closing without its tag', (h) => h.replace(' data-iseo="closing"', '')],
      ['closing first of the body', (h) => { const c = CLOSING.exec(h)![0]; return h.replace(c, '').replace('<h2 data-iseo="body">', `${c}<h2 data-iseo="body">`); }],
      ['summary after the first section', (h) => { const m = /<h2 data-iseo="(?:quick-answer|takeaways)">[\s\S]*?(?=<h2)/.exec(h)![0]; const cut = h.replace(m, ''); const at = cut.indexOf('<h2', cut.indexOf('<h2 data-iseo="body">') + 5); return cut.slice(0, at) + m + cut.slice(at); }],
      ['one FAQ question too many', (h) => h.replace(/(<h2 data-iseo="faq">.*?<\/h2>)/, `$1<h3>Is this one planned?</h3><p>${words(12)}</p>`)],
    ];
    for (const [name, mutate] of cases) {
      const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>); // a fresh seed each time
      const bad = writerText(input, mutate);
      assert.notEqual(bad, good, name);
      const s = scripted([bad, cleanupText(htmlOf(good))]);
      const logs: string[] = [];
      const r = await generateArticleV3(input, NEW_DEPS(s.call, logs));
      assert.equal(s.systems.length, 2, `${name}: Writer + Cleanup only`);
      assert.match(logs.join('\n'), /\[content-v3\] structure run=- .* kept=fixed/, name);
      assert.equal(r.cleanup.status, 'ok', `${name}: Cleanup gets the fixed article`);
      assert.equal(r.validator.passed, true, `${name}: ${JSON.stringify(r.validator.issues)}`);
      assert.equal(r.rewrite?.status, 'not_needed');
    }
  });

  test('structure: a missing section is written again before Cleanup, and Repair is not paid for it', async () => {
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    const good = writerText(input);
    const bad = writerText(input, (h) => h.replace(CLOSING, ''));
    const s = scripted([bad, good, cleanupText(htmlOf(good))]);
    const logs: string[] = [];
    const r = await generateArticleV3(input, NEW_DEPS(s.call, logs));
    assert.equal(s.systems.length, 3, 'Writer, Writer again, Cleanup');
    assert.equal(s.systems[0], s.systems[1]);
    assert.equal(s.users[1], s.users[0], 'the same inputs');
    assert.ok(s.systems[2].startsWith(CLEANUP_CORE_V1));
    assert.deepEqual(r.rewrite, { status: 'ok', codes: ['closing'], kept: 'rewrite' });
    assert.equal(r.repair.status, 'not_needed');
    assert.equal(r.validator.passed, true);
    assert.equal(r.needs_review, false);
    assert.match(logs.join('\n'), /codes=closing — writing again \(Repair cannot change the structure\)/);
    assert.match(logs.join('\n'), /rewrite=ok\/rewrite cleanup=ok/);
  });

  test('structure: still wrong after the rewrite → reported in plain words, no Repair call for it', async () => {
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    const bad = writerText(input, (h) => h.replace(CLOSING, ''));
    const s = scripted([bad, bad, cleanupText(htmlOf(bad))]);
    const logs: string[] = [];
    const r = await generateArticleV3(input, NEW_DEPS(s.call, logs));
    assert.equal(s.systems.length, 3, 'no Repair');
    assert.equal(r.needs_review, true);
    assert.equal(r.repair.ran, false);
    assert.equal(r.repair.status, 'skipped');
    assert.deepEqual(r.repair.not_fixed.map((x) => ({ check: x.check, message: x.message })), [{ check: 'closing', message: 'The closing section is missing.' }]);
    assert.match(logs.join('\n'), /repair run=- skipped: the structure differs from the plan \(closing\); Repair may not change it/);
    // With a wording failure next to it, Repair gets the wording only and its article is kept.
    const opener = '<h2 data-iseo="body">Thermostat repairs and what they involve</h2><p>';
    const worse = writerText(input, (h) => h.replace(CLOSING, '').replace(opener, `${opener}A good thermostat plays a crucial role here. `));
    const mended = htmlOf(worse).replace('A good thermostat plays a crucial role here. ', 'A good thermostat keeps the water at the set heat. ');
    const s2 = scripted([worse, worse, cleanupText(htmlOf(worse)), repairText(mended)]);
    const r2 = await generateArticleV3(INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>), NEW_DEPS(s2.call));
    assert.equal(s2.systems.length, 4);
    assert.match(s2.users[3], /check="banned_phrase"/);
    assert.doesNotMatch(s2.users[3], /check="closing"/);
    assert.equal(r2.repair.kept, 'repair');
    assert.deepEqual(r2.repair.not_fixed.map((x) => x.check), ['closing']);
  });

  test('structure: no time for a second draft plus Cleanup → the first is kept; a failed rewrite too', async () => {
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    const bad = writerText(input, (h) => h.replace(CLOSING, ''));
    const s = scripted([bad, cleanupText(htmlOf(bad))]);
    const r = await generateArticleV3(input, { ...NEW_DEPS(s.call), deadlineAt: Date.now() + 200_000 });
    assert.equal(s.systems.length, 2, 'Writer + Cleanup');
    assert.deepEqual(r.rewrite, { status: 'skipped', codes: ['closing'], kept: null });
    assert.equal(r.cleanup.status, 'ok');
    const s2 = scripted([bad, 'no article here', 'no article here', cleanupText(htmlOf(bad))]);
    const r2 = await generateArticleV3(INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>), { ...NEW_DEPS(s2.call), maxAttempts: 2 });
    assert.equal(r2.rewrite?.status, 'failed');
    assert.ok(r2.content.length > 1000, 'the first article is returned');
  });

  test("structure: the Writer's own item count alone (JSON) is reported, never sent to Repair", () => {
    const picks = { summary_form: 'quick_answer', faq_count: 0, order: 'faq_first', numbered: { items: 2, grouping: 'h2_items', kind: 'tips' } } as unknown as BlueprintPicks;
    const html = `<p>Water heater repair cost, plainly. ${words(40)}</p><h2 data-iseo="quick-answer">Answer</h2><p>${words(50)}</p><h2 data-iseo="body">One thing</h2><p>${words(300)}</p><h2 data-iseo="body">Two things</h2><p>${words(300)}</p><h2 data-iseo="closing">Book</h2><p>${words(30)}</p>`;
    const report = validateArticle({ html, picks, postSize: 'small', seedKeyword: 'water heater repair cost', regulated: false, linkedSources: 0, itemsDelivered: 3 });
    const errors = report.issues.filter((i) => i.severity === 'error');
    assert.deepEqual(errors.map((i) => [i.code, i.fix]), [['items_delivered', 'none']]);
  });

  test('R3: with too little time left, Cleanup and Repair are skipped and the article still returns', async () => {
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    const s = scripted([writerText(input)]);
    const logs: string[] = [];
    const r = await generateArticleV3(input, { ...NEW_DEPS(s.call, logs), deadlineAt: Date.now() + 60_000 });
    assert.equal(s.systems.length, 1);
    assert.equal(r.cleanup.status, 'skipped');
    assert.match(logs.join('\n'), /cleanup run=- skipped \(deadline: \d+ s left\)/);
  });

  test('audit_only: the audit is used, the Writer article is kept', async () => {
    const input = INPUT({ meta_on_approve: true } as Partial<ArticleV3Input>);
    const w = writerText(input);
    const s = scripted([w, cleanupText(htmlOf(w).replace('every winter', 'often'))]);
    const r = await generateArticleV3(input, { ...NEW_DEPS(s.call), cleanupMode: 'audit_only' });
    assert.equal(r.cleanup.status, 'audit_only');
    assert.match(r.content, /every winter/);
    assert.ok(r.audit);
  });
});

describe('23 Nov: integrity check, validator additions, link dedupe', async () => {
  const { checkIntegrity, dataFigureSet } = await import('./integrity.js');
  const { copiedRun, spellingVariant, BANNED_PHRASES, LIMIT_CONNECTIVES } = await import('./validator.js');
  const { linkSourceTokens } = await import('./postprocess.js');
  const base = '<p>Water heater repair cost in Española is $150 to $700 [S1]. Most fixes are quick.</p><h2 data-iseo="quick-answer">Q</h2><p>x</p><h2 data-iseo="body">Body</h2><ul><li>a</li><li>b</li></ul><p>See <a href="https://acme.example/book">us</a>.</p><h2 data-iseo="faq">Questions</h2><h3>Is it worth it?</h3><p>Yes.</p><h2 data-iseo="closing">Book</h2><p>Call.</p>';
  const ctx = { seedKeyword: 'water heater repair cost', targetTown: 'Española', dataFigures: dataFigureSet(['Repairs run $150 to $700.']) };

  test('each locked item is caught; an untouched article passes', () => {
    assert.equal(checkIntegrity(base, base, ctx).ok, true);
    const broken = (after: string) => checkIntegrity(base, after, ctx).broken.map((b) => b.item);
    assert.deepEqual(broken(base.replace('<h2 data-iseo="body">Body</h2>', '<h3>Body</h3>')), ['headings']);
    assert.deepEqual(broken(base.replace('data-iseo="body"', 'data-iseo="closing"')), ['headings']);
    assert.deepEqual(broken(base.replace('Is it worth it?', 'Is a repair worth it?')), ['faq']);
    assert.deepEqual(broken(base.replace('<li>b</li>', '')), ['lists']);
    assert.deepEqual(broken(base.replace(' [S1]', '')), ['tokens']);
    // 10.4: a token inside the summary may be removed (Repair's rule for summary_token).
    const withSummaryToken = base.replace('<h2 data-iseo="quick-answer">Q</h2><p>x</p>', '<h2 data-iseo="quick-answer">Q</h2><p>x [S1]</p>');
    assert.equal(checkIntegrity(withSummaryToken, base, ctx).ok, true);
    assert.deepEqual(broken(base.replace('https://acme.example/book', 'https://acme.example/x')), ['links']);
    assert.deepEqual(broken(base.replace('$150 to $700', 'a few hundred dollars')), ['figures']);
    assert.deepEqual(broken(base.replace('Water heater repair cost in Española is', 'In Española, fixing one is')), ['keyword']);
    const shorter = checkIntegrity(base, base.replace(' Most fixes are quick.', ''), ctx);
    assert.ok(shorter.ok && shorter.word_change_pct < 0 && shorter.changed_sentence_share > 0);
  });

  test('10.2 copied wording: 8 words in a row from a claim (numbers, names, units ignored); a paraphrase passes', () => {
    const claim = 'Beginners should avoid extreme practices such as headstands, shoulder stands, the lotus position and forceful breathing.';
    assert.ok(copiedRun('Beginners should avoid extreme practices such as headstands, shoulder stands and more.', claim));
    // Counted as content words: the benchmark's own list of pose names is not a copy.
    assert.equal(copiedRun("headstands, shoulder stands, the lotus position and forceful breathing are on the list of things beginners should leave for later", claim), null);
    assert.equal(copiedRun('Beginners are better off leaving advanced poses like headstands for later.', claim), null);
    // Numbers and units do not break a run: a copy with another figure is still a copy.
    assert.ok(copiedRun('A little yoga every day, even 15 minutes, is better than once every few weeks.', 'A little yoga every day, even 10 minutes, is better than once every few weeks.') !== null);
    // Quoted in the paragraph's own wording, function words and token-free (what Repair is told to rewrite).
    assert.equal(
      copiedRun('Good news: on a first visit you most likely don\u2019t need to bring anything but water and a towel [S16], since studios rent mats.', 'On a first visit you most likely don\'t need to bring anything but water and a towel, and many studios rent mats.'),
      "first visit you most likely don't need to bring anything but water and a towel",
    );
  });

  test('phrase lists come from <rules_human_style>; the connective limit leaves "and", "but", "so" alone', () => {
    assert.ok(BANNED_PHRASES.includes('plays a crucial role') && BANNED_PHRASES.includes('experts agree'));
    assert.ok(LIMIT_CONNECTIVES.includes('Moreover') && !LIMIT_CONNECTIVES.includes('and'));
    assert.equal(spellingVariant('English (US)'), 'us');
    assert.equal(spellingVariant('English (UK)'), 'uk');
    assert.equal(spellingVariant('Español'), null);
  });

  test('10.1, 10.3, 10.4 and the style checks, each with its place', () => {
    const picks = { summary_form: 'quick_answer', faq_count: 0, order: 'faq_first', numbered: null } as unknown as BlueprintPicks;
    const art = (body: string) => `<p>Water heater repair cost in Española, from Acme Plumbing.</p><h2 data-iseo="quick-answer">Answer</h2><p>${words(45)} [S1]</p>${body}<h2 data-iseo="closing">Book a repair with Acme Plumbing</h2><p>Acme Plumbing answers.</p>`;
    const v = (body: string, extra: Record<string, unknown> = {}) => validateArticle({ html: art(body), picks, postSize: 'small', seedKeyword: 'water heater repair cost', regulated: false, linkedSources: 1, businessName: 'Acme Plumbing', language: 'English (US)', ...extra } as never);
    const codes = (r: ReturnType<typeof v>) => r.issues.filter((i) => i.severity === 'error').map((i) => `${i.code}@${i.where ?? ''}`);
    const r1 = v('<h2 data-iseo="body">Why repairs cost more?</h2><p>Acme Plumbing fixes them. Acme Plumbing is quick.</p><h2 data-iseo="body">When to call?</h2><p>The colour of the water plays a crucial role. Moreover, it is robust and seamless. Furthermore, x.</p>');
    const c = codes(r1);
    assert.ok(c.some((x) => x.startsWith('summary_token@section 1')), c.join(' | '));
    assert.ok(c.some((x) => x.startsWith('business_name@section 2')), 'twice in one section');
    assert.ok(c.some((x) => x.startsWith('question_headings@')), 'both body headings are questions (more than half)');
    assert.ok(c.some((x) => x.startsWith('banned_phrase@section 3') && x.endsWith('paragraph 1')));
    assert.ok(c.some((x) => x.startsWith('limit_overused@section 3')));
    assert.ok(c.some((x) => x.startsWith('limit_connectives@section 3')));
    assert.ok(c.some((x) => x.startsWith('spelling_variant@section 3')));
    // One spelling issue for the article, naming every word and place (not one line per paragraph).
    const r3 = v('<h2 data-iseo="body">Repair or replace</h2><p>The colour changes.</p><p>Labour is billed by the hour.</p><h2 data-iseo="body">Older tanks</h2><p>Mould grows.</p>');
    const sp = r3.issues.filter((i) => i.code === 'spelling_variant');
    assert.equal(sp.length, 1);
    assert.equal(sp[0].detail, 'colour, labour, mould');
    assert.equal(sp[0].where, 'section 2 (Repair or replace), paragraph 1; section 2 (Repair or replace), paragraph 2; section 3 (Older tanks), paragraph 1');
    const r2 = v('<h2 data-iseo="body">Why repairs cost more?</h2><p>A part costs more.</p><h2 data-iseo="body">Repair or replace</h2><p>Older tanks often leak.</p>');
    assert.ok(!codes(r2).some((x) => x.startsWith('question_headings')), 'one of two is a question: allowed (no more than half)');
    assert.ok(!codes(r2).some((x) => x.startsWith('business_name')), 'the intro and the closing do not count');
    assert.ok(!r2.issues.some((i) => i.code === 'heading_first_word'), '7.5: that rule was deleted');
  });

  test('10.6: one link per URL, the lowest S-numbers first, at most 4', () => {
    const src = (u: string) => ({ url: u, title: '', date: null });
    const sources = { S1: src('https://a.gov/x'), S2: src('https://b.org/x'), S3: src('https://a.gov/x'), S5: src('https://c.edu/x'), S7: src('https://d.com/x'), S9: src('https://e.com/x') };
    const r = linkSourceTokens('<p>One [S9]. Two [S3]. Three [S1]. Four [S7]. Five [S2]. Six [S5].</p>', sources);
    assert.deepEqual(r.report.linked.map((l) => l.url), ['https://a.gov/x', 'https://d.com/x', 'https://b.org/x', 'https://c.edu/x'], 'e.com (S9) left out; a.gov linked once, at its first use');
    assert.equal((r.html.match(/<a /g) ?? []).length, 4);
    assert.doesNotMatch(r.html, /\[S\d\]/);
  });

  test('7.1 / F17: owner-answer IDs never reach the page; a mixed bracket keeps its source (Phase 7 run)', () => {
    const sources = { S1: { url: 'https://a.gov/x', title: '', date: null } };
    const r = linkSourceTokens('<p>Finding the leak costs most [O1]. Canales first [O1, O2].</p><p>Mild exercise helps [S1, O3].</p><h2>Why [O2]</h2>', sources);
    assert.doesNotMatch(r.html, /\[\s*O\d/);
    assert.match(r.html, /Finding the leak costs most\. Canales first\./);
    assert.match(r.html, /Mild exercise helps \(<a href="https:\/\/a\.gov\/x"/);
    assert.equal(r.report.owner_ids, 5);
    assert.equal(r.report.linked.length, 1);
  });
});

describe('self-test: Nathan\'s benchmark article (Case study 1) passes the checks', async () => {
  const { CASE_STUDY_1_ARTICLE_HTML: html } = await import('../content-v3/benchmark/case-study-1.article.js');
  const { CASE_STUDY_1: cs } = await import('../content-v3/benchmark/case-study-1.js');
  const { linkSourceTokens } = await import('./postprocess.js');
  const { keywordInFirstWords } = await import('./validator.js');

  test('the validator finds nothing; finishing links the benchmark\'s four sources (NCCIH, MyTopo, Cleveland Clinic, UCLA Health)', () => {
    const linked = linkSourceTokens(html, cs.research.sources);
    assert.deepEqual(linked.report.linked.map((l) => new URL(l.url).hostname), ['www.nccih.nih.gov', 'health.clevelandclinic.org', 'geo.mytopo.com', 'www.uclahealth.org']);
    const picks = { summary_form: 'quick_answer', faq_count: 3, order: 'faq_first', numbered: null } as unknown as BlueprintPicks;
    const r = validateArticle({
      html, picks, postSize: 'small', seedKeyword: cs.seed_keyword, targetTown: 'Santa Fe', regulated: false, linkedSources: linked.report.linked.length,
      faqQuestions: cs.plan.faq_questions.slice(0, 3), businessName: cs.business_name, language: cs.language,
      researchClaims: [...cs.research.facts.map((f) => f.claim), ...cs.research.local_conditions.map((c) => c.claim)],
    });
    assert.deepEqual(r.issues, []);
    assert.ok(r.word_count >= 860 && r.word_count <= 880, String(r.word_count));
  });

  test('27 Nov stemmer fix: a keyword word ending in "ss" ("class") matches its plural and itself', () => {
    assert.equal(keywordInFirstWords('<p>Your first beginner yoga class is slow.</p>', 'beginner yoga classes santa fe', 100, 'Santa Fe'), true);
    assert.equal(keywordInFirstWords('<p>A glass of water.</p>', 'glasses', 100), true);
  });
});
