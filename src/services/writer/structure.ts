/**
 * Structure fixes made by code, with no model call.
 *
 * Repair (#12) may not add, remove or move a heading, a section, a list item or an FAQ question
 * (its prompt says so, and the integrity check discards its article when it does), so a Writer
 * draft whose structure differs from the plan could never be repaired: the call was paid for and
 * thrown away. What can be put right without writing a word is put right here:
 *   - a section with no (or an unknown) data-iseo value gets the one its place implies;
 *   - the summary goes right after the introduction; a second summary is dropped;
 *   - a second FAQ section joins the first; an FAQ the plan does not have is dropped; questions
 *     over the plan's count are dropped, those the plan did not ask for first;
 *   - takeaways over the plan's count are dropped from the end;
 *   - the FAQ and the closing become the last two sections, in the planned order.
 * What is missing (a section, a question, a takeaway, a numbered item) needs the Writer: see
 * article.ts. The caller re-validates and keeps the result only when it has fewer errors.
 */
import { load } from 'cheerio';
import type { BlueprintPicks } from '../blueprint/blueprint.js';
import { splitSections, type Section } from './postprocess.js';

export interface StructureFix {
  html: string;
  /** What changed, for the log; empty = nothing to fix. */
  changes: string[];
}

type Picks = Pick<BlueprintPicks, 'summary_form' | 'takeaway_points' | 'faq_count' | 'order'>;

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function tagged(s: Section, kind: string): Section {
  const html = s.html.replace(/^<h2([^>]*)>/i, (_m, attrs: string) => `<h2${attrs.replace(/\s+data-iseo="[^"]*"/i, '')} data-iseo="${kind}">`);
  return { ...s, kind, html };
}

/** The kind an untagged section's place and contents imply; null when it can only be body text. */
function guessSummary(s: Section): 'quick-answer' | 'takeaways' | null {
  const $ = load(s.html, null, false);
  if ($('h3').length) return null;
  if (/^key takeaways:/i.test(s.heading) && $('li').length) return 'takeaways';
  return $('p').length === 1 && !$('ul, ol, table').length && $('p').text().trim().split(/\s+/).length <= 80 ? 'quick-answer' : null;
}
const looksLikeFaq = (s: Section) => {
  const $ = load(s.html, null, false);
  const qs = $('h3').toArray();
  return qs.length >= 2 && qs.every((h) => /\?\s*$/.test($(h).text()));
};

/** The section without its extra FAQ questions (unplanned ones go first, then from the end). */
function trimFaq(s: Section, count: number, planned: Set<string>): Section {
  const $ = load(s.html, null, false);
  const qs = $('h3').toArray();
  let extra = qs.length - count;
  if (extra <= 0) return s;
  const fromEnd = [...qs].reverse();
  const order = [...fromEnd.filter((h) => !planned.has(norm($(h).text()))), ...fromEnd.filter((h) => planned.has(norm($(h).text())))];
  for (const h of order) {
    if (extra-- <= 0) break;
    $(h).nextUntil('h3').remove();
    $(h).remove();
  }
  return { ...s, html: $.html() ?? s.html };
}

function trimTakeaways(s: Section, points: number): Section {
  const $ = load(s.html, null, false);
  $('li').toArray().slice(points).forEach((li) => void $(li).remove());
  return { ...s, html: $.html() ?? s.html };
}

export function fixStructure(html: string, picks: Picks, plannedFaq: readonly string[] = []): StructureFix {
  const changes: string[] = [];
  const { introHtml, sections: found } = splitSections(html);
  if (!found.length) return { html, changes };
  let sections = found;
  const has = (kind: string) => sections.some((s) => s.kind === kind);
  const isSummary = (s: Section) => s.kind === 'quick-answer' || s.kind === 'takeaways';
  const replace = (from: Section, to: Section) => {
    sections = sections.map((s) => (s === from ? to : s));
  };

  // 1. Untagged sections.
  const untagged = sections.filter((s) => !s.kind);
  if (untagged.length) {
    if (!sections.some(isSummary) && !sections[0].kind) {
      const kind = guessSummary(sections[0]);
      if (kind) replace(sections[0], tagged(sections[0], kind));
    }
    if (picks.faq_count > 0 && !has('faq')) {
      const faq = [...sections].reverse().find((s) => !s.kind && looksLikeFaq(s));
      if (faq) replace(faq, tagged(faq, 'faq'));
    }
    if (!has('closing')) {
      const last = sections.slice(-2).reverse().find((s) => !s.kind);
      if (last) replace(last, tagged(last, 'closing'));
    }
    sections = sections.map((s) => (s.kind ? s : tagged(s, 'body')));
    changes.push(`tagged ${untagged.length} section(s)`);
  }

  // 2. One summary, right after the introduction.
  const summaries = sections.filter(isSummary);
  if (summaries.length) {
    const want = picks.summary_form === 'quick_answer' ? 'quick-answer' : 'takeaways';
    const keep = summaries.find((s) => s.kind === want) ?? summaries[0];
    if (summaries.length > 1) {
      sections = sections.filter((s) => !isSummary(s) || s === keep);
      changes.push('dropped a second summary');
    }
    if (sections[0] !== keep) {
      sections = [keep, ...sections.filter((s) => s !== keep)];
      changes.push('moved the summary to the top');
    }
    const points = picks.takeaway_points;
    if (keep.kind === 'takeaways' && points && load(keep.html, null, false)('li').length > points) {
      replace(keep, trimTakeaways(keep, points));
      changes.push(`takeaways cut to ${points}`);
    }
  }

  // 3. The FAQ the plan asks for: one section, its number of questions, or none.
  const faqs = sections.filter((s) => s.kind === 'faq');
  if (faqs.length && picks.faq_count === 0) {
    sections = sections.filter((s) => s.kind !== 'faq');
    changes.push('dropped an FAQ the plan does not have');
  } else if (faqs.length) {
    if (faqs.length > 1) {
      const joined = { ...faqs[0], html: faqs.map((s, i) => (i ? s.html.replace(/^<h2[^>]*>[\s\S]*?<\/h2>/i, '') : s.html)).join('') };
      sections = sections.filter((s) => s.kind !== 'faq' || s === faqs[0]);
      replace(faqs[0], joined);
      changes.push('joined two FAQ sections');
    }
    const faq = sections.find((s) => s.kind === 'faq')!;
    const trimmed = trimFaq(faq, picks.faq_count, new Set(plannedFaq.map(norm)));
    if (trimmed !== faq) {
      replace(faq, trimmed);
      changes.push(`FAQ cut to ${picks.faq_count} question(s)`);
    }
  }

  // 4. The FAQ and the closing last, in the planned order (an earlier "closing" is body text).
  const closings = sections.filter((s) => s.kind === 'closing');
  if (closings.length > 1) {
    for (const s of closings.slice(0, -1)) replace(s, tagged(s, 'body'));
    changes.push('kept one closing');
  }
  const closing = sections.find((s) => s.kind === 'closing');
  if (closing) {
    const faq = sections.find((s) => s.kind === 'faq');
    const last = !faq ? [closing] : picks.order === 'faq_first' ? [faq, closing] : [closing, faq];
    const inPlace = sections.slice(-last.length).every((s, i) => s === last[i]);
    if (!inPlace) {
      sections = [...sections.filter((s) => !last.includes(s)), ...last];
      changes.push('put the FAQ and the closing last');
    }
  }

  return changes.length ? { html: [introHtml, ...sections.map((s) => s.html)].join(''), changes } : { html, changes };
}
