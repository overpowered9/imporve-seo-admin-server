/**
 * Integrity check after Cleanup (#11) and after Repair (#12) — "Content v3: changes to apply"
 * (23 Nov 2026), section 15 developer notes (Humanizer v1.2 sections 11.5 / 11.6).
 *
 * Compares the HTML a step returned with the HTML it received, on every LOCKED item in
 * <rules_audit>:
 *   headings      the number, order and level of h2/h3, and each h2's data-iseo value
 *   faq           the number of FAQ questions and each question's wording
 *   lists         the number of items in every list, the number of rows in every table
 *   figures       every figure that comes from the data is still there
 *   tokens        every source token ([S3]) outside the summary is still there (Repair may add one
 *                 from the data; a token in the summary may be removed, 10.4)
 *   links         every link: its address and its link text
 *   keyword       <seed_keyword>, or its closest wording, in the first two intro sentences (when
 *                 it was there before)
 * A broken item means the step's HTML is discarded (the caller keeps what it had) and the audit
 * is kept for the log. The owner's wording is not checked here: measured in testing (M2).
 *
 * Also measured for the log (section 15 "Word count" and "Change log"): the word count before and
 * after, the change in percent, and the share of the earlier sentences that changed.
 */
import { load } from 'cheerio';
import { countWords, keywordInText } from './validator.js';
import { splitSections } from './postprocess.js';

export type LockedItem = 'headings' | 'faq' | 'lists' | 'figures' | 'tokens' | 'links' | 'keyword';

export interface IntegrityContext {
  seedKeyword: string;
  targetTown?: string | null;
  /** Figures that appear anywhere in the data (research, business details, owner answers…). */
  dataFigures: Set<string>;
}

export interface IntegrityResult {
  ok: boolean;
  broken: Array<{ item: LockedItem; detail: string }>;
  words_before: number;
  words_after: number;
  /** (after − before) / before × 100, one decimal. */
  word_change_pct: number;
  /** Share (0–1) of the earlier text's sentences that are not in the new text word for word. */
  changed_sentence_share: number;
}

const TOKEN_RE = /\[\s*[Ss](\d{1,3})(?:\s*[,;]\s*[Ss]\d{1,3})*\s*\]/g;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** "1,200", "$96", "7,198" → "1200", "96", "7198"; years and plain counts too. */
export function figuresIn(text: string): string[] {
  return [...String(text ?? '').matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => m[0].replace(/,/g, '').replace(/\.0+$/, ''));
}

export function dataFigureSet(texts: Array<string | null | undefined>): Set<string> {
  const s = new Set<string>();
  for (const t of texts) for (const f of figuresIn(t ?? '')) s.add(f);
  return s;
}

/**
 * The source tokens outside the summary. A token inside the summary may go: 10.4 forbids it there,
 * and Repair's rule for that failure is "remove it. The body keeps the fact and its token" (found in
 * the STOP 2 run: removing it had made Repair's article look broken).
 */
function tokensOf(html: string): string[] {
  const { introHtml, sections } = splitSections(html);
  const kept = [introHtml, ...sections.filter((s) => s.kind !== 'quick-answer' && s.kind !== 'takeaways').map((s) => s.html)].join('\n');
  const out: string[] = [];
  for (const m of kept.matchAll(TOKEN_RE)) for (const t of m[0].matchAll(/[Ss](\d{1,3})/g)) out.push(`S${Number(t[1])}`);
  return out.sort();
}

function headingShape(html: string): string[] {
  const $ = load(html, null, false);
  return $('h2, h3').toArray().map((el) => {
    const tag = (el as unknown as { tagName: string }).tagName.toLowerCase();
    return tag === 'h2' ? `h2:${$(el).attr('data-iseo') ?? ''}` : 'h3';
  });
}

function faqQuestions(html: string): string[] {
  const faq = splitSections(html).sections.find((s) => s.kind === 'faq');
  if (!faq) return [];
  const $ = load(faq.html, null, false);
  return $('h3').toArray().map((h) => norm($(h).text()));
}

function listShape(html: string): string[] {
  const $ = load(html, null, false);
  const lists = $('ul, ol').toArray().map((l) => `${(l as unknown as { tagName: string }).tagName.toLowerCase()}:${$(l).children('li').length}`);
  const tables = $('table').toArray().map((t) => `table:${$(t).find('tr').length}`);
  return [...lists, ...tables];
}

function links(html: string): string[] {
  const $ = load(html, null, false);
  return $('a').toArray().map((a) => `${$(a).attr('href') ?? ''} | ${norm($(a).text())}`).sort();
}

function plainText(html: string): string {
  return norm(load(`<div>${html.replace(/<\/(p|li|h[23]|td|th)>/gi, '$& ')}</div>`, null, false).text());
}

/** The first two sentences of the introduction (text before the first h2). */
export function introFirstSentences(html: string, n = 2): string {
  const intro = plainText(splitSections(html).introHtml);
  const sentences = intro.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) ?? [];
  return sentences.slice(0, n).join(' ');
}

function sentences(html: string): string[] {
  return plainText(html).split(/(?<=[.!?])\s+/).map((s) => s.replace(TOKEN_RE, '').trim()).filter((s) => s.length > 20);
}

const subsetMissing = (before: string[], after: string[]): string[] => {
  const left = [...after];
  const missing: string[] = [];
  for (const b of before) {
    const i = left.indexOf(b);
    if (i === -1) missing.push(b);
    else left.splice(i, 1);
  }
  return missing;
};

export function checkIntegrity(before: string, after: string, ctx: IntegrityContext): IntegrityResult {
  const broken: IntegrityResult['broken'] = [];
  const hb = headingShape(before);
  const ha = headingShape(after);
  if (hb.join(',') !== ha.join(',')) broken.push({ item: 'headings', detail: `${hb.join(',')} → ${ha.join(',')}` });

  const fb = faqQuestions(before);
  const fa = faqQuestions(after);
  if (fb.length !== fa.length || fb.some((q, i) => q !== fa[i])) broken.push({ item: 'faq', detail: `${fb.length} → ${fa.length} questions` });

  const lb = listShape(before);
  const la = listShape(after);
  if (lb.join(',') !== la.join(',')) broken.push({ item: 'lists', detail: `${lb.join(',')} → ${la.join(',')}` });

  const missingTokens = subsetMissing(tokensOf(before), tokensOf(after));
  if (missingTokens.length) broken.push({ item: 'tokens', detail: `removed ${[...new Set(missingTokens)].join(', ')}` });

  const lkB = links(before);
  const lkA = links(after);
  if (lkB.join('\n') !== lkA.join('\n')) broken.push({ item: 'links', detail: `${lkB.length} → ${lkA.length}` });

  const afterFigures = new Set(figuresIn(plainText(after)));
  const lostFigures = [...new Set(figuresIn(plainText(before)).filter((f) => ctx.dataFigures.has(f) && !afterFigures.has(f)))];
  if (lostFigures.length) broken.push({ item: 'figures', detail: `lost ${lostFigures.join(', ')}` });

  if (keywordInText(introFirstSentences(before), ctx.seedKeyword, ctx.targetTown) && !keywordInText(introFirstSentences(after), ctx.seedKeyword, ctx.targetTown)) {
    broken.push({ item: 'keyword', detail: 'the keyword left the first two sentences of the introduction' });
  }

  const wb = countWords(before);
  const wa = countWords(after);
  const sb = sentences(before);
  const sa = new Set(sentences(after));
  return {
    ok: broken.length === 0,
    broken,
    words_before: wb,
    words_after: wa,
    word_change_pct: wb ? Math.round(((wa - wb) / wb) * 1000) / 10 : 0,
    changed_sentence_share: sb.length ? Math.round((sb.filter((s) => !sa.has(s)).length / sb.length) * 1000) / 1000 : 0,
  };
}
