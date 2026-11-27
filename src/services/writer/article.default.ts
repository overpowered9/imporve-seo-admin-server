/**
 * Live wiring for the v3 article: the Writer's seven parts and the blueprint record from the prompt
 * registry (each falls back to its in-code text, which equals the doc), the niche settings, the
 * models and timeouts from config.
 */
import { PromptManagementService, PRE_V3_LABEL } from '../prompt-management.service.js';
import { DOC_VERSION_LABEL } from '../prompt-seed.v3.js';
import { ARTIFACT_BACKUP_LABEL, ARTIFACT_LABEL, NOV23_BACKUP_LABEL, NOV23_LABEL, supersededByCode } from '../content-v3/prompt-artifact.js';
import { AUDIT_PROMPT_DEFS, type AuditPart } from './audit-prompts.js';
import { config } from '../../config/config.js';
import { contentV3Config } from '../../config/content-v3.config.js';
import { anthropicProviderCall } from '../model-call.js';
import { BLUEPRINT_DIRECTIVES_DEF, BLUEPRINT_PIECES_V1, parseBlueprintPieces } from '../blueprint/pieces.js';
import { liveNicheSettings } from '../niche-profile/niche-profile.default.js';
import { WRITER_PROMPT_DEFS, type WriterPart } from './prompt.js';
import { generateArticleV3, type ArticleV3Deps, type ArticleV3Input, type ArticleV3Result } from './article.js';
import { generateMetaV3, type MetaResult } from './meta.js';
import { detectorConfigured } from '../content-v3/detector.js';

/**
 * Templates the Writer shares with the legacy v3 chain. Their stored value is the OLD text until the
 * replace step (POST /content-v3/prompts/seed?mode=replace) has run for them, which leaves a
 * "pre-v3" backup and a "content-v3 doc" version. Before that, the doc text from code is used.
 * Found 14 Nov: production held the legacy core (asks for ===META_JSON===), so every Writer attempt
 * failed until this guard.
 */
export const LEGACY_SHARED_PARTS: ReadonlySet<WriterPart> = new Set(['core', 'rules_seo', 'rules_reader_first']);
// Migration 026 (23 Nov 2026) applies the canonical artifact text with ARTIFACT_LABEL; after it the
// stored value is the artifact's, so it is used (and later panel edits take effect).
// Migration 029 (27 Nov 2026) stores the 23 Nov text with NOV23_LABEL.
const REPLACED_LABELS = [DOC_VERSION_LABEL, PRE_V3_LABEL, ARTIFACT_LABEL, ARTIFACT_BACKUP_LABEL, NOV23_LABEL, NOV23_BACKUP_LABEL];

export interface WriterPartsSvc {
  getPromptWithVersion: PromptManagementService['getPromptWithVersion'];
  hasVersionLabelled: PromptManagementService['hasVersionLabelled'];
}

const warned = new Set<string>();
function warnOnce(key: string, line: string, log: (l: string) => void) {
  if (warned.has(key)) return;
  warned.add(key);
  log(line);
}

export async function liveWriterParts(svc: WriterPartsSvc = new PromptManagementService(), log: (l: string) => void = (l) => console.warn(l)): Promise<NonNullable<ArticleV3Deps['writerParts']>> {
  const entries = await Promise.all(
    (Object.keys(WRITER_PROMPT_DEFS) as WriterPart[]).map(async (part) => {
      const def = WRITER_PROMPT_DEFS[part];
      const code = [part, { text: def.fallback, source: 'fallback' as const }] as const;
      try {
        const v = await svc.getPromptWithVersion(def.templateType);
        if (!v.text || !v.text.trim()) return code;
        // R6: a value still labelled by migration 026 predates the changes of 23 Nov.
        if (supersededByCode(v.label, v.text, def.fallback)) {
          warnOnce(`${def.templateType}:superseded`, `[content-v3] ${def.templateType} v${v.version}: stored 23 Nov artifact superseded by code text (run migration 029: npm run migrate:v3-prompts-nov23).`, log);
          return code;
        }
        if (LEGACY_SHARED_PARTS.has(part) && !(await svc.hasVersionLabelled(def.templateType, REPLACED_LABELS))) {
          warnOnce(def.templateType, `[content-v3] ${def.templateType} still holds the pre-v3 text; using the doc text from code. Run POST /api/v1/content-v3/prompts/seed?mode=replace.`, log);
          return code;
        }
        if (part === 'core' && !v.text.includes('===WRITER_JSON===')) {
          warnOnce(`${def.templateType}:marker`, `[content-v3] the active ${def.templateType} has no ===WRITER_JSON=== output contract; using the doc text from code.`, log);
          return code;
        }
        return [part, { text: v.text, source: 'db' as const, dbVersion: v.version }] as const;
      } catch {
        return code; // not seeded yet, or Mongo unavailable
      }
    }),
  );
  return Object.fromEntries(entries) as NonNullable<ArticleV3Deps['writerParts']>;
}

/** Tests only. */
export function __resetWriterPartWarnings(): void {
  warned.clear();
}

/**
 * Cleanup (#11) core, Repair (#12) core and <rules_audit>, each from the registry with the code text
 * as fallback. A stored text without its output contract (content_v3_humanize still holds the
 * legacy humanizer until migration 029) is never sent.
 */
export async function liveAuditParts(svc: Pick<WriterPartsSvc, 'getPromptWithVersion'> = new PromptManagementService(), log: (l: string) => void = (l) => console.warn(l)): Promise<Record<AuditPart, { text: string; source: 'db' | 'fallback'; dbVersion?: number }>> {
  const entries = await Promise.all(
    (Object.keys(AUDIT_PROMPT_DEFS) as AuditPart[]).map(async (part) => {
      const def = AUDIT_PROMPT_DEFS[part];
      const code = [part, { text: def.fallback, source: 'fallback' as const }] as const;
      try {
        const v = await svc.getPromptWithVersion(def.templateType);
        if (!v.text || !v.text.trim()) return code;
        if (!v.text.includes(def.contract)) {
          warnOnce(`${def.templateType}:contract`, `[content-v3] the active ${def.templateType} v${v.version} is not the ${def.displayName} (no "${def.contract}"); using the code text. Run npm run migrate:v3-prompts-nov23.`, log);
          return code;
        }
        return [part, { text: v.text, source: 'db' as const, dbVersion: v.version }] as const;
      } catch {
        return code;
      }
    }),
  );
  return Object.fromEntries(entries) as Record<AuditPart, { text: string; source: 'db' | 'fallback'; dbVersion?: number }>;
}

export async function liveBlueprintPieces(svc = new PromptManagementService()): Promise<Readonly<Record<string, string>>> {
  try {
    const v = await svc.getPromptWithVersion(BLUEPRINT_DIRECTIVES_DEF.templateType);
    if (supersededByCode(v.label, v.text, BLUEPRINT_DIRECTIVES_DEF.fallback)) return BLUEPRINT_PIECES_V1;
    return parseBlueprintPieces(v.text) ?? BLUEPRINT_PIECES_V1;
  } catch {
    return BLUEPRINT_PIECES_V1;
  }
}

export async function liveGenerateArticle(input: ArticleV3Input, opts: { runId: string; deadlineAt?: number }): Promise<ArticleV3Result> {
  const cfg = contentV3Config();
  const svc = new PromptManagementService();
  const [writerParts, blueprintPieces, niche, auditParts] = await Promise.all([liveWriterParts(svc), liveBlueprintPieces(svc), liveNicheSettings(svc), liveAuditParts(svc)]);
  return generateArticleV3(input, {
    call: anthropicProviderCall,
    writerModel: config.anthropicWriteModel,
    metaModel: config.anthropicModel,
    writerTimeoutMs: cfg.timeoutsMs.writer,
    metaTimeoutMs: cfg.timeoutsMs.meta,
    maxAttempts: cfg.maxAttempts,
    writerParts,
    blueprintPieces,
    niche,
    targetCalibration: cfg.targetCalibration,
    deadlineAt: opts.deadlineAt,
    // 23 Nov: Cleanup (#11) and Repair (#12).
    auditParts,
    cleanupMode: cfg.cleanupMode,
    repairMode: cfg.repairMode,
    cleanupTimeoutMs: cfg.timeoutsMs.cleanup,
    repairTimeoutMs: cfg.timeoutsMs.repair,
    detectorEnabled: detectorConfigured(),
    runId: opts.runId,
  });
}

/** RO7: meta on Approve Content, on the finished article; same model, timeout and wording as before (U4). */
export async function liveGenerateMeta(seedKeyword: string, html: string, opts: { runId: string }): Promise<MetaResult> {
  const cfg = contentV3Config();
  return generateMetaV3(seedKeyword, html, { call: anthropicProviderCall, model: config.anthropicModel, timeoutMs: cfg.timeoutsMs.meta, runId: opts.runId });
}
