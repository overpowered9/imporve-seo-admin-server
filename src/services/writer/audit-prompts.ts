/**
 * PROMPT 5 · Cleanup and audit (#11) and PROMPT 6 · Repair (#12): "Content v3: changes to apply"
 * (Nathan, 23 Nov 2026), section 15. Canonical items P5.system, P6.system and R.audit, read from
 * canonical-prompts.generated.ts. No prompt text is typed in this file.
 *
 * System prompts (both identical for every article, so they are cached like the Writer's):
 *   Cleanup = P5.system core, then the six shared rules blocks, then <rules_audit>
 *   Repair  = P6.system core, then the six shared rules blocks, then <rules_audit>
 * The six blocks are the Writer's effective blocks, in WRITER_BLOCK_ORDER and the same tag wrapper,
 * so a rule tuned in the panel applies to the Writer, Cleanup and Repair alike.
 *
 * Templates (editable in Prompts V3; the in-code text is the fallback and the seed):
 *   cleanup      content_v3_humanize     (the doc: Cleanup "Replaces content_v3_humanize")
 *   repair       content_v3_repair       (new)
 *   rules_audit  content_v3_rules_audit  (new)
 * Each has an output contract: a stored text without it (for example the legacy humanizer still
 * held in content_v3_humanize) is never sent; the code text is used instead.
 */
import { CANONICAL_BLOCKS } from '../content-v3/canonical-prompts.generated.js';
import { WRITER_BLOCK_ORDER, type WriterPart } from './prompt.js';

export const CLEANUP_CORE_V1: string = CANONICAL_BLOCKS['P5.system'].text;
export const REPAIR_CORE_V1: string = CANONICAL_BLOCKS['P6.system'].text;
export const RULES_AUDIT_V1: string = CANONICAL_BLOCKS['R.audit'].text;

export type AuditPart = 'cleanup' | 'repair' | 'rules_audit';

export const AUDIT_PROMPT_DEFS = {
  cleanup: { templateType: 'content_v3_humanize' as const, displayName: 'Content v3 — Cleanup and audit (#11) core', fallback: CLEANUP_CORE_V1, contract: '===AUDIT_JSON===' },
  repair: { templateType: 'content_v3_repair' as const, displayName: 'Content v3 — Repair (#12) core', fallback: REPAIR_CORE_V1, contract: '===REPAIR_JSON===' },
  rules_audit: { templateType: 'content_v3_rules_audit' as const, displayName: 'Content v3 — Rules: audit (Cleanup + Repair)', fallback: RULES_AUDIT_V1, contract: 'LOCKED:' },
} satisfies Record<AuditPart, { templateType: string; displayName: string; fallback: string; contract: string }>;

/** Core, then the six shared rules blocks (Writer order and wrapper), then <rules_audit>. */
export function buildAuditSystem(
  core: string,
  rules: Partial<Record<Exclude<WriterPart, 'core'>, string>> = {},
  rulesAudit: string = RULES_AUDIT_V1,
): string {
  const blocks = WRITER_BLOCK_ORDER.map(([name, fallback]) => `<${name}>\n${rules[name] ?? fallback}\n</${name}>`);
  return [core, ...blocks, `<rules_audit>\n${rulesAudit}\n</rules_audit>`].join('\n\n');
}

export const buildCleanupSystem = (parts: Partial<Record<AuditPart | Exclude<WriterPart, 'core'>, string>> = {}) =>
  buildAuditSystem(parts.cleanup ?? CLEANUP_CORE_V1, parts, parts.rules_audit ?? RULES_AUDIT_V1);

export const buildRepairSystem = (parts: Partial<Record<AuditPart | Exclude<WriterPart, 'core'>, string>> = {}) =>
  buildAuditSystem(parts.repair ?? REPAIR_CORE_V1, parts, parts.rules_audit ?? RULES_AUDIT_V1);
