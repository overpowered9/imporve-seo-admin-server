/**
 * Content v3 validator — the checks code runs on every article (docs/content-v3-prompt-drafts.md:
 * Writer "Checks for the validator", <rules_seo> notes, <rules_formatting>, decision D21, C5).
 *
 * ERRORS fail the article: the Writer runs once more (U2), and if it still fails the single wizard
 * shows the issues with "Use anyway" / "Regenerate" and bulk saves a draft with the report (U3).
 * WARNINGS are reported and stored, never block.
 *
 * Errors
 *   data_iseo           every h2 carries a known data-iseo value
 *   intro               an introduction (1 to 3 paragraphs, no heading) comes first
 *   summary             exactly one summary section, directly after the introduction
 *   quick_answer_words  quick answer is one paragraph of 40–60 words
 *   takeaways           heading starts "Key takeaways: " (D21) and has 3–5 points (the blueprint's count)
 *   faq_count           FAQ questions = the blueprint's count; each <h3> followed by a <p>; no "Q:"/"A:"
 *   closing / last_two  a closing exists; FAQ and closing are the last two sections, in the blueprint's order
 *   items_delivered     a numbered title gets exactly its N items (and the Writer's JSON agrees)
 *   question_headings   no more than half of the body headings end with "?" (10.3, 23 Nov; was 1 in 3)
 *   fixed_label         no heading is a fixed label ("FAQ", "Conclusion", …); "Key takeaways: …" allowed
 *   keyword_first_100   <seed_keyword>, or its closest wording, in the first 100 words
 *   back_reference      no vague pointers ("as mentioned above", "see below", …)
 *   word_count          total words inside the size's range
 *   regulated_sources   a Regulated post links at least 3 sources (C5)
 *   business_name       10.1: the business name in the body (outside intro and closing) more than once
 *                       in a section or more than 3 times in all
 *   copied_wording      10.2: a run of 8+ words copied from a research or local-conditions claim
 *                       (numbers, names and units ignored)
 *   summary_token       10.4: a source token inside the summary
 *   banned_phrase       a phrase from BANNED PHRASES or a stock opening in <rules_human_style>
 *   limit_overused      more than one "overused word or phrase" in a paragraph (LIMITS)
 *   limit_connectives   more than one formal connective in a section (LIMITS)
 *   limit_rare          a "rare" group (stock metaphors, hype words) more than twice in the article
 *   spelling_variant    a spelling of the other variety of English than <language> sets
 * Every issue carries `where` (introduction / section N, paragraph M) for Repair's <failures>.
 * The thresholds are starting guesses ("Content v3: changes to apply" 10): see the threshold report.
 * Warnings
 *   recent_heading      a heading repeats one in <recent_headings>
 *   faq_as_heading      a body heading repeats an FAQ question
 *   em_dash             more than one em dash in a paragraph
 *   bold                more than one bold phrase in a paragraph
 *   unknown_tokens      source tokens with no matching source were removed
 *   claims_to_check     the Writer flagged sentences it was unsure about
 * V10 (the Humanizer v1.2 style thresholds) is BLOCKED until that document is provided.
 */
import { load } from 'cheerio';
import { CANONICAL_BLOCKS } from '../content-v3/canonical-prompts.generated.js';
import type { BlueprintPicks } from '../blueprint/blueprint.js';
import type { PostSize } from '../content-v3-steps/types.js';
import { splitSections } from './postprocess.js';

export type Severity = 'error' | 'warning';

export interface ValidatorIssue {
  code: string;
  severity: Severity;
  /** Plain words, shown to the user in the review notice. */
  message: string;
  detail?: string;
  /** Where in the article ("section 2, paragraph 3"), for Repair's <failures>. */
  where?: string;
  /**
   * What can put it right, when Repair cannot (Repair may not add, remove or move a heading, a
   * section, a list item or an FAQ question, and the integrity check discards an article where it
   * did): 'structure' = code (structure.ts) or a new Writer draft; 'none' = nothing to change in the
   * article. Absent = wording, which is Repair's job.
   */
  fix?: 'structure' | 'none';
}

/** The failures Repair cannot fix: the article's structure differs from the plan. */
export function structuralIssues(report: ValidatorReport): ValidatorIssue[] {
  return report.issues.filter((x) => x.severity === 'error' && x.fix === 'structure');
}

export interface ValidatorReport {
  passed: boolean;
  errors: number;
  warnings: number;
  issues: ValidatorIssue[];
  word_count: number;
}

export const SIZE_RANGE: Record<PostSize, [number, number]> = { small: [600, 1200], medium: [1200, 2400], large: [2400, 3600] };

export const FIXED_LABELS = [
  'quick answer', 'summary', 'faq', 'faqs', 'frequently asked questions', "what's next", 'whats next', 'next steps',
  'contact us', 'conclusion', 'final thoughts', 'key takeaways', 'introduction', 'overview', 'in summary', 'wrapping up',
];

/**
 * V9: a heading that is a fixed label, alone or followed only by a separator or "about/on/for …"
 * ("FAQ", "What's next", "Conclusion: …", "Final thoughts on …"). "Key takeaways: <topic>" is the
 * one allowed prefix. Apostrophes are read either way ("What's" / "Whats" / "What’s").
 */
export function isFixedLabel(heading: string): boolean {
  const h = String(heading ?? '').replace(/[‘’ʼ`]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
  if (!h) return false;
  if (/^key takeaways:\s*\S/.test(h)) return false;
  const labels = [...new Set(FIXED_LABELS.map((l) => l.replace(/'/g, "'?")))];
  const re = new RegExp(`^(?:${labels.join('|')})(?:\\s*[:\\-\u2013\u2014|.!?]|\\s+(?:about|on|for|regarding)\\b|\\s*$)`);
  return re.test(h);
}

/** V8: vague pointers to another part of the article (named cross-references are fine). */
export const BACK_REFERENCES = [
  'as mentioned above', 'as mentioned earlier', 'as mentioned before', 'as mentioned previously', 'as discussed above',
  'as discussed earlier', 'as discussed before', 'as noted above', 'as noted earlier', 'as noted before', 'as explained above',
  'as explained earlier', 'as described above', 'as described earlier', 'as outlined above', 'as outlined earlier',
  'as shown above', 'as shown below', 'as stated above', 'as stated earlier', 'as covered above', 'as covered earlier',
  'see below', 'see above', 'mentioned above', 'discussed above', 'covered above', 'outlined above', 'listed above',
  'listed below', 'as we discussed', 'as we mentioned', 'as we noted', 'as we saw', 'as we covered', 'as we explained',
  'more on this below', 'more on that below', 'more on this later', 'more on that later', 'later in this article',
  'earlier in this article', 'later in this post', 'earlier in this post', 'in the next section', 'in the previous section',
  'in the section above', 'in the section below', 'the section above', 'the section below',
];

// V7: block boundaries become spaces before the text is read, so "a</p><p>b" (compact HTML) counts
// as two words, as it reads, not one.
const BLOCK_END = /<\/(?:p|li|h[1-6]|td|th|tr|div|ul|ol|table|thead|tbody|nav|section|blockquote)>|<br\s*\/?>/gi;
const text = (html: string) =>
  load(`<div>${html.replace(BLOCK_END, (m) => `${m} `)}</div>`, null, false)
    .text()
    .replace(/\s+/g, ' ')
    .trim();

export function countWords(html: string): number {
  const t = text(html);
  return t ? t.split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w)).length : 0;
}

const norm = (s: string) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const STOP = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'at', 'my', 'your', 'is', 'are', 'how', 'what', 'near', 'me', 'with', 'vs']);
/** Light stemming: plurals and -ing / -ed forms ("turning" = "turn", "repaired" = "repair"). */
const stem = (w: string) => {
  // 27 Nov fix (found by the case study self-test): "class" lost its last "s" ("clas") while
  // "classes" became "class", so a keyword word ending in "ss" never matched. Now: -ies → -y,
  // -sses → -ss, -ss kept, -xes/-ches/-shes/-zes lose "es", any other -s is dropped.
  let x = /ies$/.test(w) ? w.replace(/ies$/, 'y')
    : /sses$/.test(w) ? w.slice(0, -2)
    : /ss$/.test(w) ? w
    : /(x|ch|sh|z)es$/.test(w) ? w.slice(0, -2)
    : /s$/.test(w) ? w.slice(0, -1)
    : w;
  if (x.length > 5 && /(ing|ed)$/.test(x)) {
    x = x.replace(/(ing|ed)$/, '');
    if (/([b-df-hj-np-tv-z])\1$/.test(x)) x = x.slice(0, -1);
  }
  return x;
};
/** "won't", "doesn't", "isn't", "can't" all contain "not" (the keyword's closest natural wording). */
const expandNegations = (t: string) => t.replace(/\b(\w+)n['’]t\b/gi, '$1 not').replace(/\bcannot\b/gi, 'can not');

/** The keyword, or its closest natural wording: every content word (light stemming) in the window. */
export function keywordInFirstWords(html: string, keyword: string, n = 100, town?: string | null): boolean {
  return keywordInWords(norm(expandNegations(text(html))).split(' ').slice(0, n), keyword, town);
}

/** The same test on a plain text (the integrity check's first two intro sentences). */
export function keywordInText(plain: string, keyword: string, town?: string | null): boolean {
  return keywordInWords(norm(expandNegations(String(plain ?? ''))).split(' '), keyword, town);
}

function keywordInWords(words: string[], keyword: string, town?: string | null): boolean {
  const window = ` ${words.join(' ')} `;
  const kw = norm(expandNegations(keyword));
  if (kw && window.includes(` ${kw} `)) return true;
  const townWords = new Set(norm(town ?? '').split(' ').filter(Boolean));
  const content = kw.split(' ').filter((w) => w && !STOP.has(w));
  const needed = content.filter((w) => !townWords.has(w));
  if (!needed.length) return true;
  const have = new Set(words.map(stem));
  return needed.every((w) => have.has(stem(w)));
}

export interface ValidateInput {
  html: string;
  picks: BlueprintPicks;
  postSize: PostSize;
  seedKeyword: string;
  targetTown?: string | null;
  regulated: boolean;
  linkedSources: number;
  unknownTokens?: string[];
  itemsDelivered?: number | null;
  claimsToCheck?: string[];
  recentHeadings?: string[];
  faqQuestions?: string[];
  /** 10.1 (23 Nov). */
  businessName?: string;
  /** 10.2 (23 Nov): the research facts' and local conditions' claims. */
  researchClaims?: string[];
  /** <language>, for spelling_variant. */
  language?: string;
}

// ---------------------------------------------------------------- 23 Nov checks: helpers

/** Every paragraph-like block (p, li, td) with where it sits, for the per-paragraph checks. */
interface Para { where: string; section: number; text: string; html: string }
function paragraphs(html: string): Para[] {
  const { introHtml, sections } = splitSections(html);
  const out: Para[] = [];
  const add = (h: string, section: number, label: string) => {
    const $ = load(h, null, false);
    $('p, li, td').toArray().forEach((el, i) => out.push({ where: `${label}, paragraph ${i + 1}`, section, text: $(el).text().replace(/\s+/g, ' ').trim(), html: $.html(el) ?? '' }));
  };
  add(introHtml, 0, 'introduction');
  sections.forEach((s, i) => add(s.html, i + 1, `section ${i + 1} (${s.heading.slice(0, 60).replace(/"/g, "'")})`));
  return out;
}

const apos = (t: string) => t.replace(/[‘’ʼ`]/g, "'");
const HS = CANONICAL_BLOCKS['R.human_style'].text;
/** The quoted phrases of the <rules_human_style> line that starts with `start` (the prompt is the list). */
export function humanStylePhrases(start: string): string[] {
  const line = HS.split('\n').find((l) => l.startsWith(start)) ?? '';
  return [...line.matchAll(/"([^"]+)"/g)]
    .map((m) => apos(m[1]).replace(/[.:]+$/, '').trim())
    .filter((p) => p && !p.includes('...') && !/\b[XY]\b/.test(p) && !p.startsWith(','));
}
export const BANNED_PHRASES = [...humanStylePhrases('- Inflated importance:'), ...humanStylePhrases('- Vague authority:')];
export const STOCK_OPENINGS = humanStylePhrases('Never open the article or a section with a stock hook.');
export const LIMIT_OVERUSED = humanStylePhrases('- Overused words and phrases');
// The line ends with its own advice ('Use no connective, or "and", "but" or "so"'): those are not limited.
export const LIMIT_CONNECTIVES = humanStylePhrases('- Formal connectives').filter((p) => !['and', 'but', 'so'].includes(p));
export const LIMIT_RARE = [...humanStylePhrases('- Stock metaphors, rare:'), ...humanStylePhrases('- Hype words, rare')];

const phraseRe = (p: string) => new RegExp(`(?<![\\p{L}\\p{N}])${apos(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'giu');
const countPhrases = (t: string, list: string[]) => list.reduce((n, p) => n + (apos(t).match(phraseRe(p))?.length ?? 0), 0);
const foundPhrases = (t: string, list: string[]) => list.filter((p) => phraseRe(p).test(apos(t)));

/** US and UK spellings that only one variety uses (a short, unambiguous list). */
const UK_ONLY = ['colour', 'colours', 'flavour', 'favour', 'favourite', 'behaviour', 'neighbour', 'neighbourhood', 'honour', 'labour', 'centre', 'centres', 'metre', 'metres', 'litre', 'litres', 'theatre', 'organise', 'organised', 'organisation', 'realise', 'realised', 'recognise', 'apologise', 'analyse', 'travelled', 'travelling', 'cancelled', 'cheque', 'tyre', 'tyres', 'licence', 'mould', 'aluminium', 'programme'];
// Audit D-7: "tire", "tires" (a UK verb) and "check-up" (usual in UK English) are not US-only.
const US_ONLY = ['color', 'colors', 'flavor', 'favor', 'favorite', 'behavior', 'neighbor', 'neighborhood', 'honor', 'labor', 'center', 'centers', 'theater', 'traveled', 'traveling', 'canceled', 'mold', 'aluminum'];
export function spellingVariant(language: string | undefined): 'us' | 'uk' | null {
  const l = String(language ?? '').toLowerCase();
  if (/\b(uk|british|united kingdom|gb|ireland|irish|australia|australian|new zealand|nz|south africa)\b/.test(l)) return 'uk';
  if (/\b(us|usa|united states|american)\b/.test(l) || /^(english|en|en-us)$/.test(l.trim())) return 'us';
  return null;
}

const UNITS = new Set(['percent', 'feet', 'foot', 'ft', 'inch', 'inches', 'miles', 'mile', 'hours', 'hour', 'minutes', 'minute', 'days', 'day', 'weeks', 'week', 'months', 'month', 'years', 'year', 'dollars', 'dollar', 'pounds', 'gallons', 'gallon', 'degrees', 'meters', 'metres', 'kg', 'lbs', 'mph', 'sq']);
/** Short function words: not counted, so a run is 8 CONTENT words (see COPIED_RUN). */
const FUNCTION_WORDS = new Set(['a', 'an', 'the', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'for', 'by', 'with', 'from', 'as', 'is', 'are', 'be', 'it', 'its', 'that', 'this', 'such']);
/**
 * Words of a text for the copied-wording check: numbers, units, names and function words dropped.
 * Each word keeps its place in apos(t), so a run can be quoted in the text's own wording.
 */
function runTokens(t: string, names: Set<string>): Array<{ w: string; start: number; end: number }> {
  const s = apos(t).replace(/\[\s*[Ss]\d{1,3}[^\]]*\]/g, (m) => ' '.repeat(m.length));
  const out: Array<{ w: string; start: number; end: number }> = [];
  for (const m of s.matchAll(/[\p{L}\p{N}']+/gu)) {
    const raw = m[0];
    const lead = raw.length - raw.replace(/^'+/, '').length;
    const trail = raw.length - raw.replace(/'+$/, '').length;
    const w = raw.slice(lead, raw.length - trail).toLowerCase();
    if (!w || /\d/.test(w) || UNITS.has(w) || names.has(w) || FUNCTION_WORDS.has(w)) continue;
    out.push({ w, start: (m.index ?? 0) + lead, end: (m.index ?? 0) + raw.length - trail });
  }
  return out;
}
const runWords = (t: string, names: Set<string>): string[] => runTokens(t, names).map((x) => x.w);
/** Capitalised words inside a claim (not its first word): names, to be ignored. */
function namesIn(claim: string): string[] {
  return claim.split(/\s+/).slice(1).filter((w) => /^[A-Z][\p{L}'-]+/u.test(w)).map((w) => w.toLowerCase().replace(/[^\p{L}'-]/gu, ''));
}
/**
 * 10.2: 8 words in a row. Counted as 8 CONTENT words (27 Nov): read literally, the check flags the
 * case study's own benchmark sentence, a list of pose names it must keep exact ("headstands,
 * shoulder stands, the lotus position and forceful breathing"). A starting guess (10), reported to
 * Nathan in the threshold report.
 */
export const COPIED_RUN = 8;
/**
 * 10.2: the first run of COPIED_RUN or more words a paragraph shares with a claim (the whole copied
 * stretch), or null. Returned in the paragraph's own wording, function words included: Repair is
 * told what to rewrite (the STOP 2 run had sent it the bare content words, "you most likely don't
 * need bring anything bring").
 */
export function copiedRun(paragraph: string, claim: string, n = COPIED_RUN): string | null {
  const names = new Set(namesIn(claim));
  const c = runWords(claim, names);
  if (c.length < n) return null;
  const grams = new Set<string>();
  for (let i = 0; i + n <= c.length; i++) grams.add(c.slice(i, i + n).join(' '));
  const p = runTokens(paragraph, names);
  const at = (k: number) => grams.has(p.slice(k, k + n).map((x) => x.w).join(' '));
  for (let i = 0; i + n <= p.length; i++) {
    if (!at(i)) continue;
    let j = i;
    while (j + 1 + n <= p.length && at(j + 1)) j++;
    return apos(paragraph).slice(p[i].start, p[j + n - 1].end);
  }
  return null;
}

export function validateArticle(i: ValidateInput): ValidatorReport {
  const issues: ValidatorIssue[] = [];
  const err = (code: string, message: string, detail?: string, where?: string) => issues.push({ code, severity: 'error', message, detail, ...(where ? { where } : {}) });
  const warn = (code: string, message: string, detail?: string, where?: string) => issues.push({ code, severity: 'warning', message, detail, ...(where ? { where } : {}) });
  /** An error Repair cannot fix (see ValidatorIssue.fix). */
  const struct = (code: string, message: string, detail?: string, where?: string) => issues.push({ code, severity: 'error', message, detail, ...(where ? { where } : {}), fix: 'structure' });
  const { introHtml, sections } = splitSections(i.html);
  const $intro = load(introHtml, null, false);

  // Every h2 has a known data-iseo value.
  const missing = sections.filter((s) => !s.kind);
  if (missing.length) struct('data_iseo', 'Some sections are missing their structure tag.', missing.map((s) => s.heading).join(' | '));

  // Introduction: first, 1–3 paragraphs, no heading.
  const introParas = $intro('p').length;
  if (!introParas) err('intro', 'The article does not start with an introduction.');
  else if (introParas > 3) err('intro', 'The introduction is longer than three paragraphs.', `${introParas} paragraphs`);

  // Exactly one summary, directly after the introduction.
  const summaries = sections.filter((s) => s.kind === 'quick-answer' || s.kind === 'takeaways');
  if (summaries.length !== 1) struct('summary', 'The article needs exactly one summary right after the introduction.', `${summaries.length} found`);
  else if (sections[0] !== summaries[0]) struct('summary', 'The summary is not directly after the introduction.');
  const summary = summaries[0];
  if (summary) {
    const $s = load(summary.html, null, false);
    // Audit D-6: every failure Repair gets names its place.
    const sumWhere = `section ${sections.indexOf(summary) + 1} (summary)`;
    if (summary.kind === 'quick-answer') {
      const paras = $s('p').toArray();
      const words = paras.length ? countWords($s.html(paras[0]) ?? '') : 0;
      if (i.picks.summary_form !== 'quick_answer') struct('summary', 'The summary form differs from the plan.', 'quick answer instead of takeaways', sumWhere);
      if (paras.length !== 1 || words < 40 || words > 60) err('quick_answer_words', 'The quick answer should be one paragraph of 40 to 60 words.', `${paras.length} paragraph(s), ${words} words`, sumWhere);
    } else {
      const points = $s('li').length;
      if (i.picks.summary_form !== 'takeaways') struct('summary', 'The summary form differs from the plan.', 'takeaways instead of a quick answer', sumWhere);
      if (!/^key takeaways:\s*\S/i.test(summary.heading)) err('takeaways', 'The takeaways heading must start with "Key takeaways:" and name the topic.', summary.heading, sumWhere);
      if (points < 3 || points > 5) struct('takeaways', 'Key takeaways need 3 to 5 points.', `${points} points`, sumWhere);
      else if (i.picks.takeaway_points && points !== i.picks.takeaway_points) struct('takeaways', 'The number of takeaways differs from the plan.', `${points} instead of ${i.picks.takeaway_points}`, sumWhere);
    }
  }

  // FAQ count and form.
  const faq = sections.find((s) => s.kind === 'faq');
  const faqSections = sections.filter((s) => s.kind === 'faq');
  const faqWhere = faq ? `section ${sections.indexOf(faq) + 1} (FAQ)` : 'FAQ section (missing; it goes before or after the closing, as the blueprint orders)';
  if (faqSections.length > 1) struct('faq_count', 'There is more than one FAQ section.', undefined, faqWhere);
  if (i.picks.faq_count > 0) {
    if (!faq) struct('faq_count', 'The FAQ section is missing.', undefined, faqWhere);
    else {
      const $f = load(faq.html, null, false);
      const qs = $f('h3').toArray();
      if (qs.length !== i.picks.faq_count) struct('faq_count', 'The number of FAQ questions differs from the plan.', `${qs.length} instead of ${i.picks.faq_count}`, faqWhere);
      const noAnswer = qs.filter((h) => !$f(h).nextAll().first().is('p'));
      if (noAnswer.length) err('faq_count', 'Every FAQ question needs a short answer paragraph.', undefined, faqWhere);
      if (/(^|>)\s*(Q|A)\s*:/m.test(faq.html)) err('faq_count', 'FAQ answers must not use "Q:" or "A:".', undefined, faqWhere);
    }
  } else if (faq) {
    struct('faq_count', 'The plan has no FAQ, but the article added one.', undefined, faqWhere);
  }

  // Closing, and the last two sections in the blueprint's order.
  const closing = sections.find((s) => s.kind === 'closing');
  if (!closing) struct('closing', 'The closing section is missing.');
  if (closing && faq) {
    const last2 = sections.slice(-2).map((s) => s.kind);
    const want = i.picks.order === 'faq_first' ? ['faq', 'closing'] : ['closing', 'faq'];
    if (last2.join() !== want.join()) struct('last_two', 'The FAQ and the closing must be the last two sections, in the planned order.', last2.join(' → '));
  } else if (closing && sections[sections.length - 1] !== closing) {
    struct('last_two', 'The closing must be the last section.');
  }

  // Numbered titles: exactly N items.
  const body = sections.filter((s) => s.kind === 'body');
  if (i.picks.numbered) {
    const n = i.picks.numbered.items;
    const delivered =
      i.picks.numbered.grouping === 'h2_items'
        ? body.length
        : body.reduce((sum, s) => sum + load(s.html, null, false)('h3').length, 0);
    // V6: as H2 sections the items may be followed by the selection guide and one short section
    // for the type's remaining content (the numbered piece), so N to N + 2 body sections.
    const ok = i.picks.numbered.grouping === 'h2_items' ? delivered >= n && delivered <= n + 2 : delivered === n;
    const itemsWhere = i.picks.numbered.grouping === 'h2_items' ? 'body sections (one per item)' : 'body sections (h3 items)';
    if (!ok) struct('items_delivered', `The title promises ${n} items, but the article has ${delivered}.`, undefined, itemsWhere);
    if (i.itemsDelivered !== n) {
      // The Writer's own count, in its JSON: there is no article text to change for this one.
      err('items_delivered', typeof i.itemsDelivered === 'number'
        ? `The writer reported ${i.itemsDelivered} items for a title that promises ${n}.`
        : `The writer did not report how many of the ${n} items it delivered.`, undefined, 'writer JSON (items_delivered)');
      issues[issues.length - 1].fix = 'none';
    }
  }

  // Headings.
  const bodyHeadings = body.map((s) => s.heading);
  // V4: a "questions" list delivers questions as its items, so its item headings are not counted.
  const questionItems = !!i.picks.numbered && /^question/.test(i.picks.numbered.kind) && i.picks.numbered.grouping === 'h2_items';
  const questions = questionItems ? [] : bodyHeadings.filter((h) => /\?\s*$/.test(h));
  // 10.3 (23 Nov): more than half of the body headings questions (was: more than one in three).
  if (bodyHeadings.length && questions.length * 2 > bodyHeadings.length) {
    err('question_headings', 'Too many body headings are questions (no more than half).', `${questions.length} of ${bodyHeadings.length}`, 'body headings');
  }
  const $all = load(i.html, null, false);
  const allHeadings = $all('h2, h3').toArray().map((h) => $all(h).text().replace(/\s+/g, ' ').trim());
  const labelled = allHeadings.filter(isFixedLabel);
  if (labelled.length) err('fixed_label', 'Headings must name what the section covers, not a fixed label.', labelled.join(' | '), `headings: ${labelled.join(' | ').slice(0, 120)}`);
  // 7.5 (23 Nov): "No two headings start with the same word" was deleted; so was its warning.
  const recent = new Set((i.recentHeadings ?? []).map(norm));
  const reused = allHeadings.filter((h) => recent.has(norm(h)));
  if (reused.length) warn('recent_heading', 'A heading repeats one from a recent post.', reused.join(' | '));
  const faqQs = new Set((i.faqQuestions ?? []).map(norm));
  const asHeading = bodyHeadings.filter((h) => faqQs.has(norm(h)));
  if (asHeading.length) warn('faq_as_heading', 'A body heading repeats an FAQ question.', asHeading.join(' | '));

  // Keyword in the first 100 words.
  if (!keywordInFirstWords(i.html, i.seedKeyword, 100, i.targetTown)) err('keyword_first_100', 'The keyword does not appear in the first 100 words.', undefined, 'introduction');

  // Vague back-references.
  const plain = norm(text(i.html));
  const backRefs = BACK_REFERENCES.filter((p) => ` ${plain} `.includes(` ${norm(p)} `));
  if (backRefs.length) {
    const at = sections.map((sec, idx) => ({ sec, idx })).filter(({ sec }) => backRefs.some((b) => ` ${norm(text(sec.html))} `.includes(` ${norm(b)} `))).map(({ sec, idx }) => `section ${idx + 1} (${sec.heading.slice(0, 60).replace(/"/g, "'")})`);
    err('back_reference', 'Sections must stand alone: avoid "as mentioned above" or "see below".', backRefs.join(', '), at.join('; ') || 'introduction');
  }

  // ---------------------------------------------------------------- 23 Nov checks
  const paras = paragraphs(i.html);
  // 10.4: no source token in the summary (the body holds them).
  if (summary && /\[\s*[Ss]\d/.test(summary.html)) err('summary_token', 'The summary must not carry source references.', undefined, `section ${sections.indexOf(summary) + 1} (summary)`);

  // 10.1: the business name in the body, outside the introduction and the closing.
  const bn = String(i.businessName ?? '').trim();
  if (bn) {
    let total = 0;
    sections.forEach((s, idx) => {
      if (s.kind === 'closing') return;
      const n = countPhrases(load(s.html, null, false).root().text(), [bn]);
      total += n;
      if (n > 1) err('business_name', 'The business name appears too often in one section; use "I", "we" or a plain description.', `${n} times`, `section ${idx + 1} (${s.heading.slice(0, 60).replace(/"/g, "'")})`);
    });
    if (total > 3) err('business_name', 'The business name appears too often in the body; use "I", "we" or a plain description.', `${total} times`, 'body');
  }

  // 10.2: a run of 8+ words copied from a research claim.
  for (const claim of i.researchClaims ?? []) {
    for (const p of paras) {
      const run = copiedRun(p.text, claim);
      if (run) {
        err('copied_wording', 'A sentence copies its source word for word; paraphrase it.', `"${run}"`, p.where);
        break;
      }
    }
  }

  // <rules_human_style>: banned phrases and stock openings (errors; Repair rewrites the smallest unit).
  for (const p of paras) {
    const banned = foundPhrases(p.text, BANNED_PHRASES);
    if (banned.length) err('banned_phrase', 'A banned phrase is used.', banned.join(', '), p.where);
    const opening = STOCK_OPENINGS.find((o) => apos(p.text).toLowerCase().startsWith(o.toLowerCase()));
    if (opening) err('banned_phrase', 'A paragraph opens with a stock hook.', opening, p.where);
    const over = countPhrases(p.text, LIMIT_OVERUSED);
    if (over > 1) err('limit_overused', 'Too many overused words in one paragraph (at most one).', foundPhrases(p.text, LIMIT_OVERUSED).join(', '), p.where);
  }
  sections.forEach((s, idx) => {
    const t = load(s.html, null, false).root().text();
    const n = countPhrases(t, LIMIT_CONNECTIVES);
    if (n > 1) err('limit_connectives', 'Too many formal connectives in one section (at most one).', foundPhrases(t, LIMIT_CONNECTIVES).join(', '), `section ${idx + 1} (${s.heading.slice(0, 60).replace(/"/g, "'")})`);
  });
  const allText = text(i.html);
  const rare = countPhrases(allText, LIMIT_RARE);
  if (rare > 2) err('limit_rare', 'Stock metaphors or hype words are used more than twice.', foundPhrases(allText, LIMIT_RARE).join(', '), 'whole article');

  // Spelling for <language>: one issue for the article, naming every word and place (one per
  // paragraph had shown the owner the same line many times in the STOP 2 compatibility run).
  const variant = spellingVariant(i.language);
  if (variant) {
    const wrong = variant === 'us' ? UK_ONLY : US_ONLY;
    const words = new Set<string>();
    const places: string[] = [];
    for (const p of paras) {
      const hits = foundPhrases(p.text, wrong);
      if (!hits.length) continue;
      hits.forEach((h) => words.add(h));
      places.push(p.where);
    }
    if (places.length) err('spelling_variant', `Spelling does not follow ${variant === 'us' ? 'US' : 'UK'} English.`, [...words].join(', '), places.join('; '));
  }

  // Word count inside the size's range (source tokens are not words).
  const words = countWords(i.html.replace(/\s?\[\s*[Ss]\d{1,3}(?:\s*[,;]\s*[Ss]\d{1,3})*\s*\]/g, ''));
  const [lo, hi] = SIZE_RANGE[i.postSize];
  if (words < lo || words > hi) err('word_count', `The article has ${words} words; this size needs ${lo} to ${hi}.`);

  // Regulated: at least 3 linked sources (C5).
  if (i.regulated && i.linkedSources < 3) err('regulated_sources', 'A regulated article must cite at least 3 sources.', `${i.linkedSources} linked`);

  // Paragraph-level style (warnings).
  const pEls = $all('p').toArray();
  const dashy = pEls.filter((p) => ($all(p).text().match(/—/g) ?? []).length > 1).length;
  if (dashy) warn('em_dash', 'Some paragraphs use more than one em dash.', `${dashy} paragraph(s)`);
  const bold = pEls.filter((p) => $all(p).find('strong').length > 1).length;
  if (bold) warn('bold', 'Some paragraphs have more than one bold phrase.', `${bold} paragraph(s)`);
  if (i.unknownTokens?.length) warn('unknown_tokens', 'Some source references had no matching source and were removed.', i.unknownTokens.join(', '));
  if (i.claimsToCheck?.length) warn('claims_to_check', 'The writer flagged sentences to check.', i.claimsToCheck.slice(0, 5).join(' | '));

  const errors = issues.filter((x) => x.severity === 'error').length;
  return { passed: errors === 0, errors, warnings: issues.length - errors, issues, word_count: words };
}
