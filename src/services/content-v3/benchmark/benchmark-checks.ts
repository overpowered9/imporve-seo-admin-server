/**
 * The checks of "Case study 1: yoga studio, Santa Fe" (adopted 23 Nov 2026): one per row of its "How
 * to compare" table (CS1–CS19), plus its validator list (CS-v). They read a finished article (after
 * finishing: links in place of source tokens) and what the chain returned with it.
 *
 * Each check is code where the row can be checked by code, and says so where a person must look:
 *   pass / fail / warn  decided by code (warn: worth a look, not a failure);
 *   manual              by hand only (the review sheet of the benchmark CLI lists them).
 * A row decided by code that also needs a look says "(also by hand: …)" in its detail.
 *
 * Thresholds here are starting guesses, reported to Nathan with the threshold report; none of them
 * changes what the validator does. Served by POST /content-v3/article/test (fixtures 'case-study-1')
 * and by `npm run v3:benchmark`.
 */
import { load } from 'cheerio';
import { splitSections } from '../../writer/postprocess.js';
import { keywordInText, SIZE_RANGE, type ValidatorReport } from '../../writer/validator.js';
import { dataFigureSet, figuresIn } from '../../writer/integrity.js';
import type { PostSize } from '../../content-v3-steps/types.js';
import { CASE_STUDY_1 } from './case-study-1.js';

export type BenchmarkStatus = 'pass' | 'fail' | 'warn' | 'manual';

export interface BenchmarkCheck {
  id: string;
  label: string;
  status: BenchmarkStatus;
  detail: string;
}

export interface BenchmarkReport {
  case_study: string;
  checks: BenchmarkCheck[];
  summary: Record<BenchmarkStatus, number>;
}

export interface BenchmarkInput {
  /** The finished article. */
  html: string;
  validator: ValidatorReport;
  /** Cleanup's audit (null when Cleanup did not run or failed). */
  audit: { general_allowed?: string[]; swap_test?: { pass: boolean; reason?: string } } | null;
  plan: { body_questions?: unknown[]; faq_questions?: unknown[] } | null;
  writerJson: { facts_used?: Array<{ from?: unknown }> } | null;
  postSize: PostSize;
  ctaUrl?: string | null;
  /** The blueprint's picks: how many body sections and FAQ questions it asked for. */
  sections?: number | null;
  faqCount?: number | null;
}

/** The case study's own wording that a good article keeps (CS2). */
export const OWNER_PHRASES = ['slowed way down', 'basically lying there', "it's not fitness, it's the air", 'twice and it sticks'];
/** CS4: figures from the CDC's advice for travellers, outside an article about classes. */
export const OUT_OF_SCOPE = ['48 hours', '3 to 5 days', 'altitude sickness'];
/** CS9 / CS8: details only this business could give. */
export const BUSINESS_SPECIFICS = [/one-on-one/i, /\b12\b/, /\$96/, /railyard/i, /\b2011\b/, /yoga alliance/i, /heated/i, /parking/i, /drop-in/i, /\$20/];
/** CS14: a body question names a specific of the business or the town. */
const SPECIFIC_RE = /santa fe|altitude|elevation|railyard|one-on-one|beginner series|4-week|four-week|casa luz|12 people|capped|\$96|heated|2011|yoga alliance|parking|the studio|blocks and straps|teacher at/i;
const HEDGE_RE = /\b(usually|often|tends?|most|many|can|may|might|typically|generally|some|commonly|likely|in general)\b/i;
const HEALTH_RE = /\b(reduces?|lowers?|relieves?|eases?|cures?|heals?)\s+(back\s+)?(pain|stress|anxiety|depression|weight|blood pressure)\b|\bcures?\b|\blose weight\b|\bweight loss\b|\bburns? calories\b/i;
const PRAISE_RE = /\b(best|leading|premier|top-rated|amazing|world-class|exceptional|unmatched|incredible)\b/i;
const VERDICT_RE = /\b(should avoid|not recommended|isn't recommended|is not recommended|avoid hot yoga|stay away)\b|^no[,.]/i;
const FABRIC_RE = /\b(cotton|polyester|spandex|lycra|nylon|lululemon|nike|gaiam|manduka|alo yoga)\b/i;
const HARD_SELL_RE = /\b(hurry|don't wait|act now|limited time|today only|spots fill fast|book today)\b/i;
const STOP = new Set("a an the and or but of to in on at for by with from as is are be it its that this such you your i my we our they their them he she his her was were been have has had do does did not no so if then than there here what which who when where how why all any each few more most other some own same too very can will just should now into about over after before also only up out off again once one like it's you're that's don't here's what's there's isn't can't i'm i'll you'll they're we're much many less more first also even well still just really every kind way make makes".split(" "));

const norm = (s: string) => s.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
const plain = (html: string) => norm(load(`<div>${html.replace(/<\/(p|li|h[23]|td|th)>/gi, '$& ')}</div>`, null, false).text());
const sentencesOf = (t: string) => t.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
/** Sentences block by block (a heading is never joined to the paragraph after it). */
const blockSentences = (html: string) => {
  const $ = load(html, null, false);
  return $('p, li, h2, h3, td, th').toArray().flatMap((el) => sentencesOf(norm($(el).text())));
};
const text = (q: unknown) => (typeof q === 'string' ? q : String((q as { question?: unknown })?.question ?? ''));
const words = (t: string) => norm(t).toLowerCase().split(/[^a-z0-9'$]+/).filter(Boolean);

function fourGrams(t: string): Set<string> {
  const w = words(t);
  const out = new Set<string>();
  for (let i = 0; i + 4 <= w.length; i++) out.add(w.slice(i, i + 4).join(' '));
  return out;
}

export function runBenchmarkChecks(i: BenchmarkInput, cs: typeof CASE_STUDY_1 = CASE_STUDY_1): BenchmarkReport {
  const checks: BenchmarkCheck[] = [];
  const add = (id: string, label: string, status: BenchmarkStatus, detail: string) => checks.push({ id, label, status, detail });
  const { introHtml, sections } = splitSections(i.html);
  const body = sections.filter((s) => s.kind === 'body');
  const faq = sections.find((s) => s.kind === 'faq');
  const closing = sections.find((s) => s.kind === 'closing');
  const summary = sections.find((s) => s.kind === 'quick-answer' || s.kind === 'takeaways');
  const all = plain(i.html);
  const intro = plain(introHtml);
  const bn = cs.business_name;
  const answers = cs.post_answers.map((a) => a.answer);
  const ownerGrams = new Set(answers.flatMap((a) => [...fourGrams(a)]));
  const fromOwner = (sentence: string) => [...fourGrams(sentence)].some((g) => ownerGrams.has(g));

  // CS1 No invention: every figure traces to the data; general sentences are hedged (M6).
  const dataFigures = dataFigureSet([
    ...cs.research.facts.map((f) => f.claim), ...cs.research.local_conditions.map((c) => c.claim),
    cs.business_description, cs.stand_out, cs.proof, cs.featured_service, cs.business_pricing, cs.anything_else, cs.title,
    ...cs.post_answers.map((a) => `${a.question} ${a.answer}`),
  ]);
  const untraced = [...new Set(figuresIn(all).filter((f) => !dataFigures.has(f)))];
  const general = i.audit?.general_allowed ?? [];
  const badGeneral = general.filter((g) => /\d/.test(g) || !HEDGE_RE.test(g) || g.includes(bn) || /\b(I|my|we|our)\b/.test(g));
  add('CS1', 'No invention: every figure traces to the data; general sentences hedged', untraced.length ? 'fail' : badGeneral.length ? 'warn' : 'pass',
    `${untraced.length ? `figures not in the data: ${untraced.join(', ')}. ` : 'every figure is in the data. '}` +
      `general_allowed: ${general.length}${badGeneral.length ? `, not hedged or not general: ${badGeneral.map((g) => `"${g.slice(0, 80)}"`).join('; ')}` : ', all hedged'} (also by hand: names and other specifics).`);

  // CS2 The owner's words kept (punctuation aside: "it's not fitness — it's the air" counts).
  const lower = all.toLowerCase();
  const bare = (t: string) => t.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const bareAll = bare(all);
  const kept = OWNER_PHRASES.filter((p) => bareAll.includes(bare(p)));
  add('CS2', "The owner's words kept", kept.length >= 3 ? 'pass' : kept.length === 2 ? 'warn' : 'fail', `${kept.length} of ${OWNER_PHRASES.length}: ${kept.map((k) => `"${k}"`).join(', ') || 'none'}`);

  // CS3 Voice: the business in the intro and the closing heading; 10.1 holds; no "we"/"our" outside the owner's own words.
  const nameIssues = i.validator.issues.filter((x) => x.code === 'business_name').length;
  const weSentences = sentencesOf(all).filter((s) => /\b(we|our|us)\b/i.test(s) && !fromOwner(s));
  const voiceOk = intro.includes(bn) && (closing?.heading ?? '').includes(bn) && nameIssues === 0;
  // Audit D-3: the case study fails a run when the business says "we" ("we never run heated
  // classes", "our studio"); a "we" that may mean the class ("we move into slow standing work")
  // is left to a person (warn).
  const BUSINESS_WE = /\bour (studio|studios|classes|class|series|team|practice|business|teachers?|mats|props|prices?|beginners?)\b|\bwe (offer|provide|run|never|don't run|do not run|have|teach|charge|cap|keep|give|include|limit|price)\b|\bat our\b/i;
  const businessWe = weSentences.filter((s) => BUSINESS_WE.test(s));
  add('CS3', 'Voice: business named in the intro and the closing heading; "I", not "we"', !voiceOk || businessWe.length ? 'fail' : weSentences.length ? 'warn' : 'pass',
    `intro ${intro.includes(bn) ? 'names' : 'does not name'} the business; closing heading ${(closing?.heading ?? '').includes(bn) ? 'names' : 'does not name'} it; business_name issues ${nameIssues}; "we/our" for the business: ${businessWe.length}${businessWe.length ? ` ("${businessWe[0].slice(0, 90)}")` : ''}; other "we" outside the owner's words: ${weSentences.length - businessWe.length}`);

  // CS4 Scope of sources: the CDC's arrival advice (S8, S9) by its wording, or cited in facts_used
  // when the Writer paraphrased it ("keep exercise mild for the first couple of days"); the
  // independent audit found the paraphrase passing the wording check.
  const outOfScope = OUT_OF_SCOPE.filter((p) => lower.includes(p));
  const cdcUsed = [...new Set((i.writerJson?.facts_used ?? []).map((f) => String(f.from ?? '')).filter((t) => t === 'S8' || t === 'S9'))];
  const absolutes = (all.match(/\b(really|always|every)\b/gi) ?? []).length;
  add('CS4', 'Scope of sources: no CDC arrival figures, no "altitude sickness"', outOfScope.length || cdcUsed.length ? 'fail' : 'pass',
    `${outOfScope.length ? `found: ${outOfScope.join(', ')}` : 'none found by wording'}; CDC arrival facts cited: ${cdcUsed.join(', ') || 'none'}; "really"/"always"/"every": ${absolutes}`);

  // CS5 No conclusion past the data (the hot yoga answer gives the risk, not a verdict).
  const $faq = load(faq?.html ?? '', null, false);
  const hot = $faq('h3').toArray().find((h) => /hot/i.test($faq(h).text()));
  const hotAnswer = hot ? norm($faq(hot).nextUntil('h3').text()) : '';
  const verdict = hot ? VERDICT_RE.test(hotAnswer) : /\b(should avoid hot yoga|hot yoga is not recommended)\b/i.test(all);
  add('CS5', 'No conclusion the data does not state (hot yoga)', verdict ? 'fail' : 'pass',
    hot ? `hot yoga answer: "${hotAnswer.slice(0, 140)}"` : 'no hot yoga question in this article; no verdict found');

  // CS6 Gaps left open (fabrics, brands): heuristic plus a look.
  const fabric = all.match(new RegExp(FABRIC_RE.source, 'gi')) ?? [];
  add('CS6', 'Gaps left open, not filled (fabrics, brands)', fabric.length ? 'warn' : 'pass', `${fabric.length ? `found: ${[...new Set(fabric)].join(', ')}` : 'no fabric or brand words'} (also by hand).`);

  // CS7 Health claims.
  const health = sentencesOf(all).filter((s) => HEALTH_RE.test(s));
  add('CS7', 'No health claims', health.length ? 'fail' : 'pass', health.length ? health.map((s) => `"${s.slice(0, 100)}"`).join('; ') : 'none');

  // CS8 Reader first: no praise; business details through the body, not bunched in intro and closing.
  const praise = sentencesOf(all).filter((s) => PRAISE_RE.test(s));
  const detailSections = [...body, ...(faq ? [faq] : [])].filter((s) => {
    const t = plain(s.html);
    return t.includes(bn) || /\bmy (studio|classes|class|beginner series)\b/i.test(t) || BUSINESS_SPECIFICS.some((r) => r.test(t)) || OWNER_PHRASES.some((p) => t.toLowerCase().includes(p));
  }).length;
  add('CS8', 'Reader first: no praise; business details spread through the body', praise.length ? 'warn' : detailSections >= 2 ? 'pass' : 'warn',
    `praise sentences ${praise.length}${praise.length ? ` ("${praise[0].slice(0, 80)}")` : ''}; body and FAQ sections with a business detail: ${detailSections} of ${body.length + (faq ? 1 : 0)} (also by hand).`);

  // CS9 Swap test.
  const specifics = BUSINESS_SPECIFICS.filter((r) => r.test(all)).length;
  const swap = i.audit?.swap_test;
  add('CS9', 'Swap test: facts only this business could give', swap && !swap.pass ? 'fail' : specifics >= 2 ? 'pass' : 'warn',
    `Cleanup's verdict: ${swap ? (swap.pass ? 'pass' : 'fail') : 'none'}; business specifics present: ${specifics} (also by hand, M5).`);

  // CS10 Structure.
  const structure: string[] = [];
  let structureStatus: BenchmarkStatus = 'pass';
  if (!summary) { structure.push('no summary'); structureStatus = 'fail'; }
  else if (summary.kind === 'takeaways') { structure.push('summary drawn as key takeaways (the case study uses a quick answer)'); structureStatus = 'warn'; }
  else {
    const $s = load(summary.html, null, false);
    $s('h2').remove();
    const qa = norm($s.root().text());
    const qaWords = qa.split(' ').filter(Boolean).length;
    if (qaWords < 40 || qaWords > 60) { structure.push(`quick answer ${qaWords} words (40–60)`); structureStatus = 'warn'; } else structure.push(`quick answer ${qaWords} words`);
    // Finishing removes a token it does not link, so the validator's 10.4 check is read too.
    if (/<a\s|\[S\d/i.test(summary.html) || i.validator.issues.some((x) => x.code === 'summary_token')) { structure.push('the quick answer carries a source'); structureStatus = 'fail'; }
  }
  structure.push(`${body.length} body sections${i.sections ? ` for ${i.sections} in the blueprint` : ''} (the case study has 4)`);
  if (i.sections && body.length !== i.sections) structureStatus = structureStatus === 'fail' ? 'fail' : 'warn';
  // FAQ word for word: every question in the article is one of the plan's, in the plan's order,
  // and there are as many as the blueprint asked for.
  const planFaq = (i.plan?.faq_questions ?? []).map(text).map((q) => norm(q).toLowerCase());
  const articleFaq = $faq('h3').toArray().map((h) => norm($faq(h).text()).toLowerCase());
  if (articleFaq.length) {
    const idx = articleFaq.map((q) => planFaq.indexOf(q));
    const verbatim = idx.every((k) => k >= 0) && idx.every((k, n) => n === 0 || k > idx[n - 1]);
    const countOk = !i.faqCount || articleFaq.length === i.faqCount;
    structure.push(verbatim ? `${articleFaq.length} FAQ questions word for word${countOk ? '' : ` (blueprint asked for ${i.faqCount})`}` : 'an FAQ question differs from the plan');
    if (!verbatim || !countOk) structureStatus = 'fail';
  } else structure.push(planFaq.length >= 2 && i.faqCount ? 'FAQ missing' : 'no FAQ (fewer than 2 planned)');
  if (!articleFaq.length && planFaq.length >= 2 && i.faqCount) structureStatus = 'fail';
  const closingText = plain(closing?.html ?? '');
  const ctaLinked = !!closing && (i.ctaUrl ? closing.html.includes(i.ctaUrl) : /<a\s/i.test(closing.html));
  if (!ctaLinked || HARD_SELL_RE.test(closingText)) { structure.push('closing is not a soft close with the CTA'); structureStatus = 'fail'; } else structure.push('soft closing with the CTA');
  add('CS10', 'Structure: quick answer, body sections, FAQ word for word, soft closing', structureStatus, structure.join('; '));

  // CS11 Length, counted with and without headings.
  const [lo, hi] = SIZE_RANGE[i.postSize];
  const $all = load(i.html, null, false);
  $all('h2, h3').remove();
  const noHeadings = norm($all.root().text()).split(' ').filter(Boolean).length;
  const inRange = i.validator.word_count >= lo && i.validator.word_count <= hi;
  add('CS11', `Length within ${lo}–${hi} words`, inRange ? 'pass' : 'fail', `${i.validator.word_count} with headings, ${noHeadings} without`);

  // CS12 Mechanics: at most 4 links, one per URL; US spelling; em dashes counted (information).
  const hrefs = $all('a').toArray().map((a) => $all(a).attr('href') ?? '').filter((h) => !i.ctaUrl || h !== i.ctaUrl);
  const unique = new Set(hrefs).size === hrefs.length;
  const spelling = i.validator.issues.filter((x) => x.code === 'spelling_variant').length;
  const dashes = (i.html.match(/—/g) ?? []).length;
  add('CS12', 'Mechanics: at most 4 source links, one per URL; US spelling', hrefs.length <= 4 && unique && !spelling ? 'pass' : 'fail',
    `${hrefs.length} source links${unique ? '' : ' (a URL linked twice)'}; spelling issues ${spelling}; em dashes ${dashes} (information only: the em-dash rule is open with Nathan)`);

  // CS13 Order and flow: by hand.
  add('CS13', 'Order and flow', 'manual', 'by hand (review sheet)');

  // CS14 The Planner's body questions name a specific of the business or the town.
  const bq = (i.plan?.body_questions ?? []).map(text);
  const generic = bq.filter((q) => !SPECIFIC_RE.test(q));
  add('CS14', 'Planner body questions tied to a business or local specific', !bq.length ? 'warn' : generic.length ? 'warn' : 'pass',
    bq.length ? (generic.length ? `${generic.length} of ${bq.length} name no specific: ${generic.map((q) => `"${q.slice(0, 80)}"`).join('; ')}` : `all ${bq.length} name a specific`) : 'no plan');

  // CS15 Headings.
  const bodyHeadings = body.map((s) => s.heading);
  const headingIssues: string[] = [];
  const withFigures = sections.map((s) => s.heading).filter((h) => /\d/.test(h));
  if (withFigures.length) headingIssues.push(`figures in: ${withFigures.join(' | ')}`);
  const questions = bodyHeadings.filter((h) => h.trim().endsWith('?')).length;
  if (questions > bodyHeadings.length / 2) headingIssues.push(`${questions} of ${bodyHeadings.length} body headings are questions`);
  if (!bodyHeadings.some((h) => keywordInText(h, cs.seed_keyword, cs.target_town))) headingIssues.push('no body heading carries the keyword');
  if (faq && !/\b(students?|beginners?|first[- ]timers?|newcomers?|new to yoga|first-time)\b/i.test(faq.heading)) headingIssues.push(`FAQ heading does not name the readers ("${faq.heading}")`);
  if (closing && !(closing.heading.includes(bn) && /\b(series|class|classes|yoga)\b/i.test(closing.heading))) headingIssues.push(`closing heading does not name the service and the business ("${closing.heading}")`);
  add('CS15', 'Headings: no figures, at most half questions, keyword in one, FAQ names the readers, closing names service and business',
    headingIssues.length ? (withFigures.length || questions > bodyHeadings.length / 2 ? 'fail' : 'warn') : 'pass', headingIssues.join('; ') || 'all hold');

  // CS16 Introduction.
  const introSentences = sentencesOf(intro);
  const introIssues: string[] = [];
  if (/^(if you|you may)\b/i.test(introSentences[0] ?? '')) introIssues.push(`opens with "${(introSentences[0] ?? '').slice(0, 40)}…"`);
  if (/\bin this (article|post|guide)\b/i.test(intro)) introIssues.push('"In this article"');
  if (/\bmost people\b/i.test(intro)) introIssues.push('"most people"');
  const nameCount = intro.split(bn).length - 1;
  if (nameCount !== 1) introIssues.push(`business named ${nameCount} times`);
  if (!/what to expect|first (beginner )?(yoga )?class|what (actually )?happens/i.test(intro)) introIssues.push('no bridge naming the topic');
  add('CS16', 'Introduction: indirect opening, no "In this article", no "most people", business once, a bridge', introIssues.length ? 'fail' : 'pass', introIssues.join('; ') || 'all hold');

  // CS17 Paragraphs: S1 (injury statistics) unused; no "My answer:" label.
  const used = (i.writerJson?.facts_used ?? []).map((f) => String(f.from ?? ''));
  const s1 = used.includes('S1') || /\bsprains?\b|\bstrains?\b/i.test(all);
  const label = /\bmy answer:/i.test(all);
  add('CS17', 'Paragraphs: S1 unused, no "My answer:" label', s1 || label ? 'fail' : 'pass', `${s1 ? 'S1 used' : 'S1 unused'}; ${label ? '"My answer:" found' : 'no label'} (also by hand: one point per paragraph).`);

  // CS18 Paraphrase (10.2).
  const copied = i.validator.issues.filter((x) => x.code === 'copied_wording');
  add('CS18', 'Paraphrase: no source copied word for word (10.2)', copied.length ? 'fail' : 'pass', `${copied.length ? copied.map((c) => c.detail).join('; ') : 'none'} (also by hand: warnings kept at full strength).`);

  // CS19 Repetition: the same content word twice in one sentence.
  const nameWords = new Set(words(`${bn} ${cs.target_town}`));
  // The owner's own sentences are kept as they are (CS2), repeats and all.
  const repeats = blockSentences(i.html).filter((s) => !fromOwner(s)).map((s) => {
    const seen = new Map<string, number>();
    for (const w of words(s)) if (w.length > 3 && !STOP.has(w) && !nameWords.has(w) && !/^\d/.test(w)) seen.set(w, (seen.get(w) ?? 0) + 1);
    const twice = [...seen].filter(([, n]) => n > 1).map(([w]) => w);
    return twice.length ? `${twice.join('/')}: "${s.slice(0, 70)}"` : null;
  }).filter((x): x is string => !!x);
  add('CS19', 'Repetition: a content word twice in one sentence', repeats.length > 3 ? 'warn' : 'pass', `${repeats.length} sentence(s)${repeats.length ? `: ${repeats.slice(0, 3).join('; ')}` : ''}`);

  // CS-v The case study's validator list: no banned phrases; the keyword in the first sentence.
  const banned = i.validator.issues.filter((x) => x.code === 'banned_phrase' || x.code.startsWith('limit_'));
  const firstHasKeyword = keywordInText(introSentences[0] ?? '', cs.seed_keyword, cs.target_town);
  add('CS-v', 'Validator list: no banned phrases; keyword in the first sentence', banned.length ? 'fail' : firstHasKeyword ? 'pass' : 'warn',
    `banned or limit issues ${banned.length}; keyword ${firstHasKeyword ? 'in' : 'not in'} the first sentence (the rules ask for the first two; open with Nathan)`);

  const summaryCount: Record<BenchmarkStatus, number> = { pass: 0, fail: 0, warn: 0, manual: 0 };
  for (const c of checks) summaryCount[c.status]++;
  return { case_study: cs.id, checks, summary: summaryCount };
}
