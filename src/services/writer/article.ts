/**
 * Content v3 article — from the approved plan to the finished, checked article (phase 8).
 *
 *   1 final proof level (G6): business Regulated → Regulated unless the user turned it off for this
 *     post; Standard business → Regulated only when the check suggested it and the user kept it.
 *   2 <niche_profile> (N4) and <blueprint> (B1–B12), with <recent_headings> from the site's history.
 *   3 the Writer (WR1–WR4): cached system prompt (core + six rules blocks), per-article user message.
 *   4 "Content v3: changes to apply" (23 Nov 2026), section 15:
 *       Writer → sanitize (the [S#] tokens stay) → Cleanup #11 → integrity check → validator
 *       → Repair #12, once, when the validator fails or Cleanup's swap test fails → integrity check
 *       → validator → the version with fewer failures (tie: the smaller word-count change)
 *       → finishing: link tokens (10.6) → TOC → disclaimer → final allowlist → meta.
 *     A step whose HTML breaks a locked item is discarded (integrity.ts). Cleanup and Repair are
 *     skipped when the deadline cannot cover them (AUDIT_STEP_MIN_MS); the article is still returned.
 *     Switches: CONTENT_V3_CLEANUP on|audit_only|off, CONTENT_V3_REPAIR prompt|writer|off ("writer" is
 *     the old interim U2: one more Writer run, kept as a rollback). "regulated sources" alone with
 *     fewer than 3 research sources skips the repair step (A2). Still failing → needs_review (U3).
 *   5 U4 meta on the final article; the FAQ read from the HTML for the schema.
 */
import { runModelCall, promptVersionLabel, type ProviderCall } from '../model-call.js';
import { buildBlueprint, servicePriceAvailable, recentHeadingsBlock, rescaledBlueprint, type BlueprintPins, type BlueprintPicks, type HistoryPost } from '../blueprint/blueprint.js';
import { BLUEPRINT_PIECES_V1 } from '../blueprint/pieces.js';
import { buildNicheProfile, DEFAULT_NICHE_SETTINGS, type NicheSettings } from '../niche-profile/niche-profile.js';
import { disclaimerFor } from '../niche-profile/niche-profile.default.js';
import type { PlannerStepOutput } from '../content-v3-steps/planner.step.js';
import type { PostSize } from '../content-v3-steps/types.js';
import type { MappedResearch } from '../research/research.service.js';
import { buildWriterSystem, WRITER_PROMPT_DEFS, type WriterPart } from './prompt.js';
import { buildWriterUserMessage, withAnswerIds, type PointOfView } from './user-message.js';
import { checkIntegrity, dataFigureSet, type IntegrityResult } from './integrity.js';
import { failuresFrom, notFixedMessage, runCleanup, runRepair, type AuditDataInput, type CleanupAudit, type RepairFailure } from './audit-steps.js';
import { buildCleanupSystem, buildRepairSystem, type AuditPart } from './audit-prompts.js';
import {
  addTableOfContents,
  extractFaq,
  faqSchema,
  finalSanitize,
  headingsOf,
  insertDisclaimer,
  linkSourceTokens,
  parseWriterOutput,
  sanitizeArticle,
  type FaqPair,
  type WriterOutput,
} from './postprocess.js';
import { fixStructure } from './structure.js';
import { structuralIssues, validateArticle, SIZE_RANGE, type ValidatorIssue, type ValidatorReport } from './validator.js';
import { generateMetaV3, META_PROMPT_VERSION } from './meta.js';

export type ArticleType = 'cost' | 'decision' | 'question' | 'topic';

export interface ArticleV3Input {
  title: string;
  seed_keyword: string;
  language?: string;
  /** Niche key or label (resolveNiche maps both). */
  niche?: string;
  niche_profile?: string | null;
  reach: 'local' | 'nationwide';
  target_town?: string;
  featured_service?: string;
  business_description?: string;
  ideal_client?: string;
  business_name?: string;
  stand_out?: string;
  /** 7.2 / 11.1 (23 Nov): what the business can back up. */
  proof?: string;
  /** 6.1 (23 Nov): the site's table of contents setting (Auto / Include / Omit). */
  toc_pref?: 'auto' | 'include' | 'omit';
  business_pricing?: string;
  business_proof_level: 'standard' | 'regulated';
  /** The post-level check suggested Regulated (topics list or Planner). */
  regulated_suggested: boolean;
  /** Step 2's Keep (true) / Turn off (false); null when no line was shown. */
  regulated_choice: boolean | null;
  plan: PlannerStepOutput;
  title_form?: string | null;
  title_items?: number | null;
  research: MappedResearch | null;
  article_type?: ArticleType;
  post_size: PostSize;
  point_of_view?: PointOfView;
  tone?: string;
  cta?: { text?: string; url?: string; phone?: string };
  post_answers?: Array<{ question: string; answer: string; id?: string }>;
  anything_else?: string;
  pins?: BlueprintPins;
  /** The site's last 20 v3 posts (newest first) plus this bulk batch's earlier ones. */
  history: Array<HistoryPost & { headings?: string[] }>;
  rng?: () => number;
  /**
   * RO7 (23 Nov 2026): the single wizard writes meta on "Approve Content", on the finished article
   * (POST /content-v3/meta), so the article request skips it. Bulk has no Approve step and keeps it.
   */
  meta_on_approve?: boolean;
}

export interface ArticleV3Deps {
  call: ProviderCall;
  writerModel: string;
  metaModel: string;
  writerTimeoutMs: number;
  metaTimeoutMs: number;
  maxAttempts?: number;
  writerParts?: Partial<Record<WriterPart, { text: string; source: 'db' | 'fallback'; dbVersion?: number | null }>>;
  niche?: { settings: NicheSettings; standardPiece?: string; regulatedPiece?: string; disclaimers?: Record<string, string> };
  blueprintPieces?: Readonly<Record<string, string>>;
  /** A1: word-target factor per size (config CONTENT_V3_TARGET_CALIBRATION_JSON); missing = 1. */
  targetCalibration?: Partial<Record<PostSize, number>>;
  /** The request's deadline (epoch ms, B-3): no model attempt starts after it. */
  deadlineAt?: number;
  /** Cleanup core, Repair core and <rules_audit> (registry or code); missing = the code text. */
  auditParts?: Partial<Record<AuditPart, { text: string; source: 'db' | 'fallback'; dbVersion?: number | null }>>;
  cleanupMode?: 'on' | 'audit_only' | 'off';
  repairMode?: 'prompt' | 'writer' | 'off';
  cleanupTimeoutMs?: number;
  repairTimeoutMs?: number;
  /** 13.8: an Originality.ai key is set; the handler scans after the response. */
  detectorEnabled?: boolean;
  runId?: string;
  log?: (line: string) => void;
  now?: () => number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** B-3: a second Writer run needs at least this much time before the deadline (a Large run is ~2 min). */
export const SECOND_RUN_MIN_MS = 150_000;
/** R3 (23 Nov): Cleanup or Repair starts only with this much time left before the deadline. */
export const AUDIT_STEP_MIN_MS = 120_000;

/**
 * A1: how much the second Writer run's targets move after a draft outside the size's range — up by
 * the shortfall (1.1–1.6×) when too short, down (0.7–0.95×) when too long; 1 when the length is fine.
 */
export function repairTargetFactor(words: number, size: PostSize): number {
  const [lo, hi] = SIZE_RANGE[size];
  if (words > 0 && words < lo) return clamp(lo / words, 1.1, 1.6);
  if (words > hi) return clamp(hi / words, 0.7, 0.95);
  return 1;
}

/** Distance in words from the size's range (0 inside it): breaks a tie between two drafts (A1). */
export function rangeDistance(words: number, size: PostSize): number {
  const [lo, hi] = SIZE_RANGE[size];
  return words < lo ? lo - words : words > hi ? words - hi : 0;
}

/**
 * A2 (decision 14 Nov): a second run cannot add sources the research did not supply, so when
 * "regulated sources" is the only failure and research gave fewer than 3 sources, it is skipped.
 */
export function skipSecondRun(report: ValidatorReport, sourceCount: number): boolean {
  const codes = report.issues.filter((i) => i.severity === 'error').map((i) => i.code);
  return codes.length > 0 && codes.every((c) => c === 'regulated_sources') && sourceCount < 3;
}

/**
 * 10.5 "undersize is reported, never padded": an article shorter than its size never goes to Repair
 * as a failure; the shortfall is reported instead. Repair's own rule says the same ("The article is
 * shorter than its size range: report it. Never pad."), yet in the STOP 2 probes it padded every
 * time it was given the failure: +18.5% words when the shortfall was the only failure (P8), +22.7%
 * with the CDC arrival figures when it came with a failed swap test (P7). Repair still gets every
 * other failure; an article that is too long still goes to it.
 */
export function isUndersize(report: ValidatorReport, size: PostSize): boolean {
  return report.word_count < SIZE_RANGE[size][0] && report.issues.some((i) => i.severity === 'error' && i.code === 'word_count');
}

export interface ArticleV3Result {
  content: string;
  meta_title: string;
  meta_description: string;
  faq: FaqPair[];
  faq_schema: Record<string, unknown> | null;
  validator: ValidatorReport;
  needs_review: boolean;
  repaired: boolean;
  proof_level: 'standard' | 'regulated';
  article_type: ArticleType;
  picks: BlueprintPicks;
  fingerprint: string;
  headings: string[];
  linked_sources: Array<{ token: string; url: string }>;
  writer_json: WriterOutput['json'];
  writer_attempts: number;
  /** Cleanup's audit (section 15), or null when Cleanup did not run or its answer was unreadable. */
  audit: CleanupAudit | null;
  cleanup: { status: 'ok' | 'discarded' | 'audit_only' | 'skipped' | 'failed' | 'off'; integrity?: IntegrityResult; reason?: string; ms: number };
  /** The new draft written when the first one's structure is wrong in a way Repair may not touch. */
  rewrite?: { status: 'not_needed' | 'ok' | 'skipped' | 'failed'; codes: string[]; kept: 'rewrite' | 'first' | null };
  repair: {
    ran: boolean;
    mode: 'prompt' | 'writer' | 'off';
    status: 'not_needed' | 'ok' | 'discarded' | 'skipped' | 'failed';
    failures: RepairFailure[];
    /** Repair's not_fixed, with the plain-words line step 4 shows. */
    not_fixed: Array<{ check: string; reason: string; message: string }>;
    kept: 'repair' | 'previous' | null;
    integrity?: IntegrityResult;
  };
  /** 11.2: the owner answers the article uses (Cleanup's owner_answers_used, else the Writer's facts_used) of those given. */
  owner_answers: { used: string[]; given: number };
  /** 13.8 placeholder: the detector score, logged only. */
  detector: { provider: 'originality'; status: 'skipped_no_key' | 'pending'; score: number | null };
  cost: { writer: number | null; cleanup: number | null; repair: number | null; meta: number | null };
  usage: { writer: unknown[]; cleanup: unknown[]; repair: unknown[]; meta: unknown[] };
  prompt_version: string;
  /** OPS2: every text the article was built from, by version (the Writer system prompt, the niche
   *  profile block with its type adjustment lines, the blueprint pieces, the interim meta prompt). */
  prompt_versions: { writer: string; niche_profile: string; blueprint: string; meta: string };
  /** Where each of the seven Writer parts came from: an activated registry version, or the in-code
   *  text. The admin tester shows this, so "my panel edit is live" stops being a guess. */
  prompt_sources: WriterPromptSource[];
  model: string;
  messages: { system: string; user: string; blueprint: string; niche_profile: string };
  timings: { writer_ms: number; cleanup_ms: number; repair_ms: number; meta_ms: number; total_ms: number };
}

/** WRITER max_tokens by size: room for the article plus adaptive thinking (billed only when used). */
export const WRITER_MAX_TOKENS: Record<PostSize, number> = { small: 10_000, medium: 16_000, large: 24_000 };

export function finalProofLevel(business: 'standard' | 'regulated', suggested: boolean, choice: boolean | null): 'standard' | 'regulated' {
  if (business === 'regulated') return choice === false ? 'standard' : 'regulated';
  return suggested && choice !== false ? 'regulated' : 'standard';
}

/** One label for the whole system prompt: the parts' sources and one hash of the exact text sent. */
/**
 * content_v3_writer@code#<hash>, or @db<n>of7#<hash> when n of the 7 parts came from the registry.
 * The hash covers the exact system text sent, so equal hashes mean byte-identical prompts.
 */
export interface WriterPromptSource {
  templateType: string;
  displayName: string;
  source: 'db' | 'fallback';
  dbVersion?: number | null;
}

/** One row per Writer part, in the order the system prompt assembles them. */
export function writerPromptSources(parts: ArticleV3Deps['writerParts']): WriterPromptSource[] {
  return (Object.keys(WRITER_PROMPT_DEFS) as WriterPart[]).map((part) => {
    const def = WRITER_PROMPT_DEFS[part];
    const got = parts?.[part];
    return {
      templateType: def.templateType,
      displayName: def.displayName,
      source: got?.source === 'db' ? 'db' : 'fallback',
      dbVersion: got?.source === 'db' ? got.dbVersion ?? null : null,
    };
  });
}

export function writerPromptLabel(system: string, parts: ArticleV3Deps['writerParts']): string {
  const db = Object.values(parts ?? {}).filter((p) => p?.source === 'db').length;
  const base = promptVersionLabel({ templateType: 'content_v3_writer', source: 'fallback', text: system });
  return db ? base.replace('@code', `@db${db}of7`) : base;
}

export async function generateArticleV3(input: ArticleV3Input, deps: ArticleV3Deps): Promise<ArticleV3Result> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const now = deps.now ?? (() => Date.now());
  const started = now();

  const proof_level = finalProofLevel(input.business_proof_level, input.regulated_suggested, input.regulated_choice);
  const article_type: ArticleType = input.pins?.article_type ?? input.article_type ?? (input.plan.article_type as ArticleType) ?? 'topic';
  const settings = deps.niche?.settings ?? DEFAULT_NICHE_SETTINGS;
  const niche = buildNicheProfile({
    niche: input.niche,
    profileOverride: input.niche_profile,
    reach: input.reach,
    proofLevel: proof_level,
    articleType: article_type,
    title: input.title,
    settings,
    standardPiece: deps.niche?.standardPiece,
    regulatedPiece: deps.niche?.regulatedPiece,
  });

  const pieces = deps.blueprintPieces ?? BLUEPRINT_PIECES_V1;
  const bp = buildBlueprint(
    {
      articleType: article_type,
      postSize: input.post_size,
      suggestedSize: input.plan.post_size,
      title: input.title,
      titleForm: input.title_form,
      titleItems: input.title_items,
      reach: input.reach,
      readiness: input.plan.searcher_profile?.readiness,
      bodyQuestions: input.plan.body_questions,
      faqQuestions: input.plan.faq_questions,
      firmest: niche.firmest,
      // 6.2 (23 Nov): service_price facts, or a business detail stating the price.
      priceAvailable: servicePriceAvailable(input.research?.facts, [input.business_pricing, input.featured_service, input.business_description]),
      tocPref: input.toc_pref,
      businessSupplied: !!(input.business_description || input.stand_out || input.featured_service),
      pins: input.pins,
      history: input.history,
      rng: input.rng,
      pieces,
      targetScale: deps.targetCalibration?.[input.post_size] ?? 1,
    },
    log,
  );
  const recentHeadings = recentHeadingsBlock(input.history, article_type);
  const recentList = input.history.filter((h) => (h.article_type ?? '') === article_type).slice(0, 20).flatMap((h) => h.headings ?? []);

  const partsText = Object.fromEntries(Object.entries(deps.writerParts ?? {}).map(([k, v]) => [k, v?.text])) as Partial<Record<WriterPart, string>>;
  const system = buildWriterSystem(partsText);
  const userFor = (blueprintBlock: string) => buildWriterUserMessage({
    nicheProfile: niche.block,
    blueprint: blueprintBlock,
    recentHeadings,
    title: input.title,
    seed_keyword: input.seed_keyword,
    language: input.language,
    post_size: input.post_size,
    business_name: input.business_name,
    niche: niche.context.nicheLabel,
    reach: input.reach,
    proof_level: proof_level,
    target_town: input.reach === 'local' ? input.target_town : undefined,
    featured_service: input.featured_service,
    business_description: input.business_description,
    stand_out: input.stand_out,
    proof: input.proof,
    ideal_client: input.ideal_client,
    tone: input.tone,
    point_of_view: input.point_of_view,
    cta: input.cta,
    post_answers: input.post_answers,
    anything_else: input.anything_else,
    searcher_profile: input.plan.searcher_profile,
    research: input.research,
  });
  const user = userFor(bp.block);
  const promptVersion = writerPromptLabel(system, deps.writerParts);
  const sources = input.research?.sources ?? {};
  const researchClaims = [...(input.research?.facts.map((f) => f.claim) ?? []), ...(input.research?.local_conditions.map((c) => c.claim) ?? [])];
  const answers = withAnswerIds(input.post_answers);

  let writerCost: number | null = 0;
  const writerUsage: unknown[] = [];
  let writerAttempts = 0;
  let writerMs = 0;

  /**
   * The validator runs on the article WITH its [S#] tokens (10.4 needs them; Cleanup and Repair
   * keep them); the linked-source count comes from a dry run of the finishing link step.
   */
  const validate = (html: string, json: WriterOutput['json'], picks: BlueprintPicks): ValidatorReport => {
    const dry = linkSourceTokens(html, sources);
    return validateArticle({
      html,
      picks,
      postSize: input.post_size,
      seedKeyword: input.seed_keyword,
      targetTown: input.target_town,
      regulated: proof_level === 'regulated',
      linkedSources: dry.report.linked.length,
      unknownTokens: dry.report.unknown,
      itemsDelivered: json.items_delivered,
      claimsToCheck: json.claims_to_check,
      recentHeadings: recentList,
      faqQuestions: input.plan.faq_questions,
      businessName: input.business_name,
      researchClaims,
      language: input.language,
    });
  };

  const writeOnce = async (userMessage: string) => {
    const t0 = now();
    const r = await runModelCall<WriterOutput>({
      step: 'writer',
      model: deps.writerModel,
      promptVersion,
      system,
      user: userMessage,
      maxTokens: WRITER_MAX_TOKENS[input.post_size],
      timeoutMs: deps.writerTimeoutMs,
      maxAttempts: deps.maxAttempts,
      call: deps.call,
      parse: parseWriterOutput,
      runId: deps.runId,
      log,
      now,
      deadlineAt: deps.deadlineAt,
    });
    writerMs += now() - t0;
    writerAttempts += r.attempts.length;
    writerUsage.push(...r.usage);
    writerCost = writerCost === null || r.cost_usd === null ? null : Math.round((writerCost + r.cost_usd) * 1e6) / 1e6;
    // B-4: only the CTA link survives from the model; source tokens stay until finishing.
    const clean = sanitizeArticle(r.value.html, { ctaUrl: input.cta?.url });
    const draft = { html: clean.html, json: r.value.json, report: validate(clean.html, r.value.json, bp.picks), user: userMessage, picks: bp.picks, block: bp.block };
    // What is wrong with the structure and needs no writing is fixed here, free (structure.ts).
    if (structuralIssues(draft.report).length) {
      const fixed = fixStructure(draft.html, bp.picks, input.plan.faq_questions);
      if (fixed.changes.length) {
        const report = validate(fixed.html, draft.json, bp.picks);
        const kept = report.errors < draft.report.errors;
        log(`[content-v3] structure run=${deps.runId ?? '-'} ${fixed.changes.join('; ')} errors=${draft.report.errors}->${report.errors} kept=${kept ? 'fixed' : 'writer'}`);
        if (kept) return { ...draft, html: fixed.html, report };
      }
    }
    return draft;
  };

  let best = await writeOnce(user);
  const timeLeft = () => (deps.deadlineAt === undefined ? Infinity : deps.deadlineAt - now());
  const errorCodes = (issues: ValidatorIssue[]) => issues.filter((x) => x.severity === 'error').map((x) => x.code).join(',');

  /**
   * A whole new draft, with rescaled targets when the length is out too (A1). The one with fewer
   * errors wins; on a tie, the one closer to the size.
   */
  const writeAgain = async (why: string) => {
    const factor = best.report.issues.some((x) => x.code === 'word_count') ? repairTargetFactor(best.report.word_count, input.post_size) : 1;
    const rescaled = factor !== 1 ? rescaledBlueprint(bp.picks, { bodyQuestions: input.plan.body_questions, faqQuestions: input.plan.faq_questions }, factor, pieces) : null;
    log(`[content-v3] validator run=${deps.runId ?? '-'} errors=${best.report.errors} codes=${errorCodes(best.report.issues)} — ${why}` + (rescaled ? ` with targets ×${factor.toFixed(2)} (${rescaled.picks.writer_targets.join('/')})` : ''));
    const second = await writeOnce(rescaled ? userFor(rescaled.block) : user);
    if (rescaled) {
      second.picks = rescaled.picks;
      second.block = rescaled.block;
    }
    const better =
      second.report.errors < best.report.errors ||
      (second.report.errors === best.report.errors && rangeDistance(second.report.word_count, input.post_size) <= rangeDistance(best.report.word_count, input.post_size));
    if (better) best = second;
    return better;
  };

  // ------------------------------------------------------------ a structure only the Writer can fix
  // A missing section, question, takeaway or numbered item: Repair may not add one, so it is
  // written again, before Cleanup (which then runs once, on the draft that is kept). Cleanup's
  // time is kept free: checking the facts matters more than the structure.
  const repairMode = deps.repairMode ?? 'prompt';
  let repaired = false;
  const rewrite: NonNullable<ArticleV3Result['rewrite']> = { status: 'not_needed', codes: [], kept: null };
  const broken = structuralIssues(best.report);
  if (repairMode === 'prompt' && broken.length) {
    rewrite.codes = [...new Set(broken.map((x) => x.code))];
    const needMs = SECOND_RUN_MIN_MS + ((deps.cleanupMode ?? 'on') === 'off' ? 0 : AUDIT_STEP_MIN_MS);
    if (timeLeft() < needMs) {
      rewrite.status = 'skipped';
      log(`[content-v3] rewrite run=${deps.runId ?? '-'} codes=${rewrite.codes.join(',')} skipped (deadline: ${Math.round(timeLeft() / 1000)} s left)`);
    } else {
      try {
        const better = await writeAgain('writing again (Repair cannot change the structure)');
        repaired = true;
        rewrite.status = 'ok';
        rewrite.kept = better ? 'rewrite' : 'first';
        log(`[content-v3] rewrite run=${deps.runId ?? '-'} codes=${rewrite.codes.join(',')} kept=${rewrite.kept} errors=${best.report.errors}`);
      } catch (err) {
        rewrite.status = 'failed';
        log(`[content-v3] rewrite run=${deps.runId ?? '-'} failed: ${err instanceof Error ? err.message : String(err)} — keeping the first article`);
      }
    }
  }
  // 7.9: facts_used "from" is a source token, an owner answer ID, anything_else or business.
  const badFrom = best.json.facts_used.map((f) => String(f.from ?? '')).filter((f) => !/^(S\d+|O\d+|anything_else|business)$/.test(f));
  if (badFrom.length) log(`[content-v3] writer run=${deps.runId ?? '-'} facts_used.from not in the contract: ${[...new Set(badFrom)].slice(0, 5).join(', ')}`);

  // ------------------------------------------------------------ Cleanup (#11)
  const auditData: AuditDataInput = {
    nicheProfile: niche.block,
    blueprint: best.block,
    title: input.title,
    seed_keyword: input.seed_keyword,
    language: input.language,
    post_size: input.post_size,
    business_name: input.business_name,
    reach: input.reach,
    proof_level,
    target_town: input.reach === 'local' ? input.target_town : undefined,
    featured_service: input.featured_service,
    business_description: input.business_description,
    stand_out: input.stand_out,
    proof: input.proof,
    tone: input.tone,
    point_of_view: input.point_of_view,
    cta: input.cta,
    post_answers: answers,
    anything_else: input.anything_else,
    research: input.research,
  };
  const integrityCtx = {
    seedKeyword: input.seed_keyword,
    targetTown: input.target_town,
    dataFigures: dataFigureSet([
      ...researchClaims, input.business_description, input.stand_out, input.proof, input.featured_service, input.business_pricing,
      ...answers.map((a) => `${a.question} ${a.answer}`), input.anything_else, input.cta?.text, input.cta?.phone, input.title,
    ]),
  };
  const auditSystemParts = {
    ...Object.fromEntries(Object.entries(partsText).filter(([k]) => k !== 'core')),
    cleanup: deps.auditParts?.cleanup?.text,
    repair: deps.auditParts?.repair?.text,
    rules_audit: deps.auditParts?.rules_audit?.text,
  };
  const auditDeps = (step: 'cleanup' | 'repair') => ({
    call: deps.call,
    model: deps.writerModel,
    system: step === 'cleanup' ? buildCleanupSystem(auditSystemParts) : buildRepairSystem(auditSystemParts),
    source: deps.auditParts?.[step]?.source ?? ('fallback' as const),
    dbVersion: deps.auditParts?.[step]?.dbVersion ?? null,
    maxTokens: WRITER_MAX_TOKENS[input.post_size],
    timeoutMs: (step === 'cleanup' ? deps.cleanupTimeoutMs : deps.repairTimeoutMs) ?? 150_000,
    maxAttempts: deps.maxAttempts,
    deadlineAt: deps.deadlineAt,
    ctaUrl: input.cta?.url,
    runId: deps.runId,
    log,
    now,
  });
  const cleanupMode = deps.cleanupMode ?? 'on';
  let audit: CleanupAudit | null = null;
  let cleanupCost: number | null = 0;
  const cleanupUsage: unknown[] = [];
  const cleanup: ArticleV3Result['cleanup'] = { status: 'off', ms: 0 };
  if (cleanupMode !== 'off') {
    if (timeLeft() < AUDIT_STEP_MIN_MS) {
      cleanup.status = 'skipped';
      cleanup.reason = `deadline: ${Math.round(timeLeft() / 1000)} s left`;
      log(`[content-v3] cleanup run=${deps.runId ?? '-'} skipped (deadline: ${Math.round(timeLeft() / 1000)} s left)`);
    } else {
      try {
        const c = await runCleanup({ ...auditData, writerJson: best.json, article: best.html }, auditDeps('cleanup'));
        cleanup.ms = c.ms;
        cleanupCost = c.cost_usd;
        cleanupUsage.push(...c.usage);
        audit = c.json;
        const integrity = checkIntegrity(best.html, c.html, integrityCtx);
        cleanup.integrity = integrity;
        const shrinkFlag = integrity.word_change_pct < -15 || integrity.words_after < SIZE_RANGE[input.post_size][0];
        if (!integrity.ok) {
          cleanup.status = 'discarded';
        } else if (cleanupMode === 'audit_only') {
          cleanup.status = 'audit_only';
        } else {
          cleanup.status = 'ok';
          best = { ...best, html: c.html, report: validate(c.html, best.json, best.picks) };
        }
        log(
          `[content-v3] cleanup run=${deps.runId ?? '-'} status=${cleanup.status} integrity=${integrity.ok ? 'ok' : `broken items=[${integrity.broken.map((b) => b.item).join(',')}]`}` +
            `${cleanup.status === 'discarded' ? ' kept=writer' : ''} words=${integrity.words_before}->${integrity.words_after} change=${integrity.word_change_pct}%${shrinkFlag ? ' flag' : ''} ` +
            `changed_sentences=${integrity.changed_sentence_share} removed=${audit.claims_removed.length} general=${audit.general_allowed.length} swap=${audit.swap_test.pass ? 'pass' : 'fail'} ` +
            `owner_used=${audit.owner_answers_used.join('+') || '-'} cost_usd=${c.cost_usd ?? 'null'} ms=${c.ms}`,
        );
      } catch (err) {
        cleanup.status = 'failed';
        cleanup.reason = err instanceof Error ? err.message.slice(0, 200) : String(err);
        log(`[content-v3] cleanup run=${deps.runId ?? '-'} failed: ${cleanup.reason} — keeping the Writer's article`);
      }
    }
  }

  // ------------------------------------------------------------ Repair (#12), once
  const swapFailed = audit?.swap_test.pass === false;
  let repairCost: number | null = 0;
  const repairUsage: unknown[] = [];
  const repair: ArticleV3Result['repair'] = { ran: false, mode: repairMode, status: 'not_needed', failures: [], not_fixed: [], kept: null };
  if ((!best.report.passed || swapFailed) && repairMode !== 'off') {
    const codes = errorCodes(best.report.issues);
    if (!swapFailed && skipSecondRun(best.report, Object.keys(sources).length)) {
      repair.status = 'skipped';
      log(`[content-v3] validator run=${deps.runId ?? '-'} errors=${best.report.errors} codes=${codes} — repair skipped (regulated sources need research: ${Object.keys(sources).length} source(s))`);
    } else if (repairMode === 'prompt') {
      // 10.5: a shortfall is reported, never sent to Repair (see isUndersize).
      const [lo, hi] = SIZE_RANGE[input.post_size];
      const shortItem = (r: ValidatorReport) => {
        const item = { check: 'word_count', reason: `${r.word_count} words; this size needs ${lo} to ${hi}` };
        return { ...item, message: notFixedMessage(item) };
      };
      const undersize = isUndersize(best.report, input.post_size);
      // The same for the structure (ValidatorIssue.fix): reported in the validator's own words.
      const structureItems = (r: ValidatorReport) => structuralIssues(r).map((x) => ({ check: x.code, reason: x.detail ?? '', message: x.message }));
      const failures = failuresFrom(best.report.issues.filter((x) => !x.fix && !(undersize && x.code === 'word_count')), swapFailed, audit?.swap_test.reason);
      // A2 again on what is left once the shortfall is taken out: "regulated sources" alone, with
      // fewer than 3 sources, is nothing Repair can fix (independent audit N-1: a too-short
      // regulated article with no research went to Repair for it, $0.20 and 49 s for nothing).
      const nSources = Object.keys(sources).length;
      const onlyRegulated = !swapFailed && failures.length > 0 && failures.every((f) => f.check === 'regulated_sources') && nSources < 3;
      if (!failures.length || onlyRegulated) {
        repair.status = 'skipped';
        repair.not_fixed = [...(undersize ? [shortItem(best.report)] : []), ...structureItems(best.report)];
        const left = errorCodes(best.report.issues.filter((x) => x.fix));
        log(
          `[content-v3] repair run=${deps.runId ?? '-'} skipped: ` +
            [
              onlyRegulated ? `regulated sources need research (${nSources} source(s))` : '',
              undersize ? `the article is too short (${best.report.word_count} words; this size needs ${lo} to ${hi}); reported, not padded (10.5)` : '',
              left ? `the structure differs from the plan (${left}); Repair may not change it` : '',
            ].filter(Boolean).join('; '),
        );
      } else if (timeLeft() < AUDIT_STEP_MIN_MS) {
        repair.status = 'skipped';
        log(`[content-v3] repair run=${deps.runId ?? '-'} skipped (deadline: ${Math.round(timeLeft() / 1000)} s left)`);
      } else {
        repair.failures = failures;
        repair.ran = true;
        try {
          const r = await runRepair({ ...auditData, audit, failures, article: best.html }, auditDeps('repair'));
          repairCost = r.cost_usd;
          repairUsage.push(...r.usage);
          repaired = true;
          const notFixed = r.json.not_fixed.filter((x) => x.check);
          repair.not_fixed = notFixed.map((x) => ({ ...x, message: notFixedMessage(x) }));
          const integrity = checkIntegrity(best.html, r.html, integrityCtx);
          repair.integrity = integrity;
          if (!integrity.ok) {
            repair.status = 'discarded';
            repair.kept = 'previous';
          } else {
            const next = validate(r.html, best.json, best.picks);
            // Fewer failures wins; on a tie, the smaller change in word count (section 15). A swap
            // test failure counts as fixed unless Repair reports it under not_fixed.
            const before = best.report.errors + (swapFailed ? 1 : 0);
            const after = next.errors + (swapFailed && notFixed.some((x) => x.check === 'swap_test') ? 1 : 0);
            const better = after < before || (after === before && Math.abs(integrity.word_change_pct) <= 0);
            repair.kept = better ? 'repair' : 'previous';
            repair.status = 'ok';
            if (better) best = { ...best, html: r.html, report: next };
          }
          if (isUndersize(best.report, input.post_size) && !repair.not_fixed.some((x) => x.check === 'word_count')) repair.not_fixed.push(shortItem(best.report));
          repair.not_fixed.push(...structureItems(best.report).filter((x) => !repair.not_fixed.some((y) => y.check === x.check)));
          log(
            `[content-v3] repair run=${deps.runId ?? '-'} failures=${failures.map((f) => f.check).join(',')} status=${repair.status} kept=${repair.kept} ` +
              `integrity=${integrity.ok ? 'ok' : `broken items=[${integrity.broken.map((b) => b.item).join(',')}]`} not_fixed=${notFixed.map((x) => `${x.check}:${x.reason}`).join(',') || '-'} ` +
              `errors=${best.report.errors} cost_usd=${r.cost_usd ?? 'null'} ms=${r.ms}`,
          );
        } catch (err) {
          repair.status = 'failed';
          log(`[content-v3] repair run=${deps.runId ?? '-'} failed: ${err instanceof Error ? err.message : String(err)} — keeping the article`);
        }
      }
    } else if (!best.report.passed) {
      // repairMode 'writer': the old interim U2, kept as a rollback (CONTENT_V3_REPAIR=writer).
      if (deps.deadlineAt !== undefined && deps.deadlineAt - now() < SECOND_RUN_MIN_MS) {
        repair.status = 'skipped';
        log(`[content-v3] validator run=${deps.runId ?? '-'} errors=${best.report.errors} codes=${codes} — second run skipped (deadline: ${Math.round((deps.deadlineAt - now()) / 1000)} s left)`);
      } else {
        repair.ran = true;
        try {
          const better = await writeAgain('writing once more (U2)');
          repaired = true;
          repair.kept = better ? 'repair' : 'previous';
          repair.status = 'ok';
        } catch (err) {
          repair.status = 'failed';
          log(`[content-v3] repair run failed run=${deps.runId ?? '-'}: ${err instanceof Error ? err.message : String(err)} — keeping the first article`);
        }
      }
    }
  }

  // ------------------------------------------------------------ finishing
  // 10.6: one link per source URL, at most 4 (lowest S first); every other token removed.
  const linked = linkSourceTokens(best.html, sources);
  if (linked.report.leftovers) log(`[content-v3] writer run=${deps.runId ?? '-'} token-like leftovers removed: ${linked.report.leftovers}`);
  if (linked.report.unknown.length) log(`[content-v3] writer run=${deps.runId ?? '-'} unknown source tokens removed: ${linked.report.unknown.join(',')}`);
  let html = addTableOfContents(linked.html, { include: best.picks.toc });
  if (proof_level === 'regulated') {
    html = insertDisclaimer(html, disclaimerFor(deps.niche?.disclaimers ?? {}, niche.context.niche?.key, niche.context.profile.key));
  }
  // B-4: one allowlist pass over the final HTML (TOC and disclaimer included); links only to the CTA
  // and the sources code linked.
  html = finalSanitize(html, { ctaUrl: input.cta?.url, sourceUrls: linked.report.linked.map((l) => l.url) });

  const tm = now();
  const meta = input.meta_on_approve
    ? { meta_title: '', meta_description: '', cost_usd: 0, usage: [] as unknown[] }
    : await generateMetaV3(input.seed_keyword, html, { call: deps.call, model: deps.metaModel, timeoutMs: deps.metaTimeoutMs, runId: deps.runId, log, deadlineAt: deps.deadlineAt });
  const metaMs = now() - tm;
  const faq = extractFaq(html);

  log(
    `[content-v3] article run=${deps.runId ?? '-'} type=${article_type} size=${input.post_size} proof=${proof_level} words=${best.report.word_count} ` +
      `validator=${best.report.passed ? 'pass' : `fail(${best.report.errors})`}${rewrite.status === 'not_needed' ? '' : ` rewrite=${rewrite.status}/${rewrite.kept ?? '-'}`} cleanup=${cleanup.status} repair=${repair.ran ? `${repair.status}/${repair.kept ?? '-'}` : repair.status} links=${linked.report.linked.length} ` +
      `fingerprint=${bp.fingerprint} redraws=${bp.redraws}`,
  );

  return {
    content: html,
    meta_title: meta.meta_title,
    meta_description: meta.meta_description,
    faq,
    faq_schema: faqSchema(faq),
    validator: best.report,
    needs_review: !best.report.passed,
    repaired,
    proof_level,
    article_type,
    picks: best.picks,
    fingerprint: bp.fingerprint,
    headings: headingsOf(html),
    linked_sources: linked.report.linked,
    writer_json: best.json,
    writer_attempts: writerAttempts,
    audit,
    cleanup,
    rewrite,
    repair,
    owner_answers: {
      used: (audit?.owner_answers_used ?? best.json.facts_used.map((f) => String(f.from ?? '')))
        .filter((id, i, all) => answers.some((a) => a.id === id) && all.indexOf(id) === i),
      given: answers.length,
    },
    detector: { provider: 'originality', status: deps.detectorEnabled ? 'pending' : 'skipped_no_key', score: null },
    cost: { writer: writerCost, cleanup: cleanupCost, repair: repairCost, meta: meta.cost_usd },
    usage: { writer: writerUsage, cleanup: cleanupUsage, repair: repairUsage, meta: meta.usage },
    prompt_version: promptVersion,
    prompt_sources: writerPromptSources(deps.writerParts),
    prompt_versions: {
      writer: promptVersion,
      niche_profile: promptVersionLabel({ templateType: 'content_v3_niche_profile', source: 'fallback', text: niche.block }),
      blueprint: promptVersionLabel({ templateType: 'content_v3_blueprint_pieces', source: 'fallback', text: JSON.stringify(pieces) }),
      meta: META_PROMPT_VERSION,
    },
    model: deps.writerModel,
    messages: { system, user: best.user, blueprint: bp.block, niche_profile: niche.block },
    timings: { writer_ms: writerMs, cleanup_ms: cleanup.ms, repair_ms: repair.ran ? Math.max(0, now() - started - writerMs - cleanup.ms - metaMs) : 0, meta_ms: metaMs, total_ms: now() - started },
  };
}

export { WRITER_PROMPT_DEFS };
