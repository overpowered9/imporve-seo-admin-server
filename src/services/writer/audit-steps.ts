/**
 * PROMPT 5 · Cleanup and audit (#11) and PROMPT 6 · Repair (#12): "Content v3: changes to apply"
 * (23 Nov 2026), section 15. The prompts are in audit-prompts.ts (canonical P5/P6/R.audit); this
 * file builds their user messages (canonical P5.data / P6.data, F15: <proof_level> after <reach>),
 * reads their answers, and runs them.
 *
 *   Cleanup  runs after the Writer, on the writing model. It audits the article and patches only
 *            what breaks a rule; returns the article, then ===AUDIT_JSON===, then the audit.
 *   Repair   runs once, only when the validator fails or Cleanup's swap test fails. It fixes the
 *            listed failures and nothing else; returns the article, then ===REPAIR_JSON===, then
 *            { not_fixed }.
 * Neither receives <searcher_profile> or <ideal_client> (Cleanup checks facts and rules, not
 * audience fit). The article travels with its [S#] tokens; code links them afterwards.
 */
import { z } from 'zod';
import { runModelCall, promptVersionLabel, type ProviderCall } from '../model-call.js';
import { joinBlocks, listTag, tag, attrString, inline } from '../content-v3-steps/xml.js';
import { POV_TEXT, SIZE_TEXT, ctaTag, postAnswersBlock, writerResearchBlock, type WriterUserInput } from './user-message.js';
import { sanitizeArticle } from './postprocess.js';
import type { ValidatorIssue } from './validator.js';
import type { PostSize } from '../content-v3-steps/types.js';

/** JSON inside a data tag: "<", ">" and "&" escaped so no value can open or close a tag. */
const escapeTagText = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const AUDIT_MARKER = '===AUDIT_JSON===';
export const REPAIR_MARKER = '===REPAIR_JSON===';

/** The data tags Cleanup and Repair share (P5.data without <writer_json> = the start of P6.data). */
export interface AuditDataInput {
  nicheProfile: string;
  blueprint: string;
  title: string;
  seed_keyword: string;
  language?: string;
  post_size: PostSize;
  business_name?: string;
  reach?: string;
  proof_level?: string;
  target_town?: string;
  featured_service?: string;
  business_description?: string;
  stand_out?: string;
  proof?: string;
  tone?: string;
  point_of_view?: WriterUserInput['point_of_view'];
  cta?: WriterUserInput['cta'];
  post_answers?: WriterUserInput['post_answers'];
  anything_else?: string;
  research?: WriterUserInput['research'];
}

/** The article HTML inside its tag, as is (it is HTML the model must return, not text to escape). */
function articleBlock(html: string): string {
  // The sanitized article holds no <article> tags; any that slipped in are neutralised.
  return `<article>\n${String(html ?? '').replace(/<\/?article\b[^>]*>/gi, '')}\n</article>`;
}

function sharedTags(i: AuditDataInput): string {
  return joinBlocks([
    tag('title', i.title),
    tag('seed_keyword', i.seed_keyword),
    tag('language', i.language),
    tag('post_size', SIZE_TEXT[i.post_size]),
    tag('business_name', i.business_name),
    tag('reach', i.reach),
    tag('proof_level', i.proof_level),
    tag('target_town', i.target_town),
    tag('featured_service', i.featured_service),
    tag('business_description', i.business_description),
    tag('stand_out', i.stand_out),
    tag('proof', i.proof),
    tag('tone', i.tone),
    tag('point_of_view', i.point_of_view ? POV_TEXT[i.point_of_view] : undefined),
    ctaTag(i.cta),
    postAnswersBlock(i.post_answers),
    tag('anything_else', i.anything_else),
    writerResearchBlock(i.research),
  ]);
}

/** Canonical P5.data, then the task line. */
export function buildCleanupUserMessage(i: AuditDataInput & { writerJson: unknown; article: string }): string {
  const head = joinBlocks([i.nicheProfile, i.blueprint]);
  const json = i.writerJson === undefined || i.writerJson === null ? '' : `<writer_json>${escapeTagText(JSON.stringify(i.writerJson))}</writer_json>`;
  return `${head}\n\n${joinBlocks([sharedTags(i), json, articleBlock(i.article)])}\n\nAudit and repair the article.`;
}

export interface RepairFailure {
  check: string;
  where: string;
  reason: string;
}

/** Validator errors (and a failed swap test) as Repair's <failure> lines: check ID, place, one line. */
export function failuresFrom(issues: ValidatorIssue[], swapTestFailed: boolean, swapReason?: string): RepairFailure[] {
  const out: RepairFailure[] = issues
    .filter((x) => x.severity === 'error')
    .map((x) => ({ check: x.code, where: x.where ?? 'whole article', reason: [x.message, x.detail].filter(Boolean).join(' ') }));
  if (swapTestFailed) out.push({ check: 'swap_test', where: 'whole article', reason: swapReason ? `No fact only this business could give (${swapReason})` : 'No fact only this business could give' });
  return out;
}

/** Canonical P6.data: Cleanup's tags without <writer_json>, then <audit>, <failures>, <article>. */
export function buildRepairUserMessage(i: AuditDataInput & { audit: CleanupAudit | null; failures: RepairFailure[]; article: string }): string {
  const head = joinBlocks([i.nicheProfile, i.blueprint]);
  const audit = i.audit ? `<audit>${escapeTagText(JSON.stringify(i.audit))}</audit>` : '';
  const failures = listTag('failures', i.failures.map((f) => `<failure${attrString({ check: f.check, where: f.where })}>${inline(f.reason)}</failure>`));
  return `${head}\n\n${joinBlocks([sharedTags(i), audit, failures, articleBlock(i.article)])}\n\nRepair the article.`;
}

// ---------------------------------------------------------------- answers

const strs = z.array(z.string()).catch([]).default([]);
export const cleanupAuditSchema = z.object({
  claims_removed: strs,
  claims_unresolved: strs,
  general_allowed: strs,
  owner_answers_used: strs,
  swap_test: z.object({ pass: z.boolean(), reason: z.string().catch('').default('') }),
  structure_issues: strs,
});
export type CleanupAudit = z.infer<typeof cleanupAuditSchema>;

export const repairJsonSchema = z.object({
  not_fixed: z.array(z.object({ check: z.string().catch('').default(''), reason: z.string().catch('').default('') })).catch([]).default([]),
});
export type RepairJson = z.infer<typeof repairJsonSchema>;

/** A line that opens the article: a block element at the start of a line. */
const ARTICLE_START = /(^|\n)[ \t]*(?=<(?:p|h2|h3|ul|ol|table|div|section|blockquote)\b)/i;

/**
 * Article, marker, JSON — the Writer's output rules (JSON last), with one difference: a note before
 * the article is dropped, not a failed attempt. In the STOP 2 Repair probes the writing model opened
 * 3 of 8 outputs, on both attempts, with its own plan ("Looking at the failures: …"), so the step
 * failed and the article went out unrepaired. What follows the note is still checked (integrity,
 * validator), and `preamble_chars` goes to the log.
 */
function splitOutput<S extends z.ZodTypeAny>(text: string, marker: string, schema: S): { html: string; json: z.infer<S>; preamble_chars: number } {
  const raw = String(text ?? '');
  const at = raw.lastIndexOf(marker);
  if (at < 0) throw new Error(`missing ${marker}`);
  let html = raw.slice(0, at).replace(/^\s*```(?:html)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  let preamble_chars = 0;
  if (!html.startsWith('<')) {
    const m = ARTICLE_START.exec(html);
    if (!m) throw new Error('text before the article');
    preamble_chars = m.index + m[0].length;
    html = html.slice(preamble_chars).trim();
  }
  if (html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length < 200) throw new Error('article too short');
  const tail = raw.slice(at + marker.length);
  const start = tail.indexOf('{');
  const end = tail.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('no JSON after the marker');
  return { html, json: schema.parse(JSON.parse(tail.slice(start, end + 1))), preamble_chars };
}

export const parseCleanupOutput = (text: string) => splitOutput(text, AUDIT_MARKER, cleanupAuditSchema);
export const parseRepairOutput = (text: string) => splitOutput(text, REPAIR_MARKER, repairJsonSchema);

// ---------------------------------------------------------------- running them

export interface AuditStepDeps {
  call: ProviderCall;
  model: string;
  system: string;
  /** For the prompt version label: where the core came from. */
  source: 'db' | 'fallback';
  dbVersion?: number | null;
  maxTokens: number;
  timeoutMs: number;
  /** At most 2: a failed audit step costs time, and the article is fine without it. */
  maxAttempts?: number;
  deadlineAt?: number;
  ctaUrl?: string | null;
  runId?: string;
  log?: (line: string) => void;
  now?: () => number;
}

export interface AuditStepResult<T> {
  html: string;
  json: T;
  cost_usd: number | null;
  usage: unknown[];
  attempts: number;
  ms: number;
  prompt_version: string;
}

async function runAuditStep<T>(step: 'cleanup' | 'repair', templateType: string, user: string, parse: (t: string) => { html: string; json: T; preamble_chars?: number }, d: AuditStepDeps): Promise<AuditStepResult<T>> {
  const now = d.now ?? (() => Date.now());
  const t0 = now();
  const promptVersion = promptVersionLabel({ templateType, source: d.source, dbVersion: d.dbVersion, text: d.system });
  const r = await runModelCall<{ html: string; json: T; preamble_chars?: number }>({
    step,
    model: d.model,
    promptVersion,
    system: d.system,
    user,
    maxTokens: d.maxTokens,
    timeoutMs: d.timeoutMs,
    maxAttempts: Math.min(2, d.maxAttempts ?? 2),
    call: d.call,
    parse,
    runId: d.runId,
    log: d.log,
    now,
    deadlineAt: d.deadlineAt,
  });
  if (r.value.preamble_chars) d.log?.(`[content-v3] ${step} run=${d.runId ?? '-'} note before the article dropped (${r.value.preamble_chars} chars)`);
  // The same allowlist as the Writer's article (tokens kept; links only to the CTA).
  const clean = sanitizeArticle(r.value.html, { ctaUrl: d.ctaUrl });
  return { html: clean.html, json: r.value.json, cost_usd: r.cost_usd, usage: r.usage, attempts: r.attempts.length, ms: now() - t0, prompt_version: promptVersion };
}

export function runCleanup(input: AuditDataInput & { writerJson: unknown; article: string }, d: AuditStepDeps): Promise<AuditStepResult<CleanupAudit>> {
  return runAuditStep('cleanup', 'content_v3_humanize', buildCleanupUserMessage(input), parseCleanupOutput, d);
}

export function runRepair(input: AuditDataInput & { audit: CleanupAudit | null; failures: RepairFailure[]; article: string }, d: AuditStepDeps): Promise<AuditStepResult<RepairJson>> {
  return runAuditStep('repair', 'content_v3_repair', buildRepairUserMessage(input), parseRepairOutput, d);
}

/**
 * Repair's not_fixed in plain words for step 4 (section 15: "Couldn't add business detail: answer
 * the owner questions to make this article yours.").
 */
export function notFixedMessage(item: { check: string; reason: string }): string {
  if (item.check === 'swap_test') return "Couldn't add business detail: answer the owner questions to make this article yours.";
  if (item.check === 'word_count') return 'The article is shorter or longer than its size; it was not padded or cut.';
  if (item.check === 'items_delivered') return 'The article does not have the number of items the title promises.';
  if (item.check === 'regulated_sources') return 'A regulated article needs at least 3 sources; research found fewer.';
  return `Not fixed: ${item.check.replace(/_/g, ' ')}${item.reason ? ` (${item.reason})` : ''}.`;
}
