/**
 * Content v3 prompts = the lead's canonical artifact (CONTENT_V3_PROMPTS_CANONICAL.md, 25 Oct text;
 * since 27 Nov 2026 with "Content v3: changes to apply" of 23 Nov applied, migration 029).
 *
 * Two things live here, both built on the same slot list:
 *
 *   applyArtifactPrompts()  the stored-value update behind migration 026. For every Exact slot it
 *                           makes the canonical text the ACTIVE version of the registry template,
 *                           after backing up the previous active value once as a version labelled
 *                           "pre-artifact-2026-11". A slot whose active text already hashes to the
 *                           canonical text is left alone, so running it again changes nothing.
 *                           Nothing is deleted: every earlier version stays selectable in the panel.
 *
 *   verifyArtifactPrompts() what `npm run prompts:verify` prints: per slot, the sha256 the product
 *                           EFFECTIVELY uses (resolved exactly as the live code resolves it, guards
 *                           and fallbacks included) next to the expected canonical sha256, and the
 *                           stored DB value beside it.
 *
 * Slots are the canonical index's Exact items. The keyword-data variants (EXTRA, Option B, off by
 * default) and the editable settings are not artifact text and are not touched here.
 */
import { createHash } from 'node:crypto';
import type { IPromptTemplate, IPromptVersion } from '../../models/prompt.models.js';
import { CANONICAL_BLOCKS, CANONICAL_PIECES } from './canonical-prompts.generated.js';
import { V3_STEP_PROMPT_DEFS } from '../content-v3-steps/prompts.js';
import { RESEARCH_PROMPT_DEF } from '../research/prompt.js';
import { WRITER_PROMPT_DEFS, buildWriterSystem, type WriterPart } from '../writer/prompt.js';
import { BLUEPRINT_DIRECTIVES_DEF, BLUEPRINT_PIECE_CANONICAL_KEYS, parseBlueprintPieces } from '../blueprint/pieces.js';
import { NICHE_REGULATED_PIECE_DEF, NICHE_STANDARD_PIECE_DEF } from '../niche-profile/pieces.js';
import { AUDIT_PROMPT_DEFS, buildCleanupSystem, buildRepairSystem, type AuditPart } from '../writer/audit-prompts.js';

/** Migration 026 (23 Nov 2026): the canonical artifact of 25 Oct. */
export const ARTIFACT_LABEL = 'content-v3 artifact 2026-11-23';
export const ARTIFACT_BACKUP_LABEL = 'pre-artifact-2026-11';
/** Migration 029 (27 Nov 2026): the artifact with "Content v3: changes to apply" (23 Nov) applied. */
export const NOV23_LABEL = 'content-v3 changes 2026-11-23';
export const NOV23_BACKUP_LABEL = 'pre-changes-2026-11-23';

/**
 * The 25 Oct canonical text of each slot, by sha256 (as migration 026 stored it), computed from
 * origin/main 409ff94 on 27 Nov 2026.
 */
export const OCT25_SLOT_SHA256: Readonly<Record<string, string>> = Object.freeze({
  content_v3_title: 'd0881236521221e777c1c44b2163ced47d4b1ec96c8f88699fae9de38f40e487',
  content_v3_research: '215b9a5596165443785bc1afd1202d50fb080ab7e8808040f6dd9fa77faa0ad9',
  content_v3_intelligence: '85e5204b3fad2737dbc09bbc79e35eb3cfddd169b66614a9199cfdf9a7379ee7',
  content_v3_system: '9e9990574ae08747c05c5fbb231bc0eb71641437b9b09bd1fbe111706baaacc0',
  content_v3_blueprint_directives: '5093e1d4743bc36ae3bbe7104238401045ad1db7bb7a6db0830d76d37693c9ba',
  content_v3_niche_standard_piece: '8d3af7e718117f8a31a216489d3468fc1cee0d6c978a53ef016bd727617b8fb6',
  content_v3_niche_regulated_piece: 'd9c1ffcc94109579df821cf2740d77d4ace3abb40183d0ce93dd84033b519271',
  content_v3_seo_rules: '0c2b30bddbe16ff8113dd575b7ee71e927236fbf3f77559ef75dd864460ef855',
  content_v3_rules_local_seo: '0f67a34bc38749d4dd21ea1468da160adff4370ec0c5a80fffec243ce5b55c7b',
  content_v3_rules_no_invention: '1b97980e58708b01aa6664ee0ae1da7c6690035d0f76b93774aafc52b0f356fe',
  content_v3_business_context: '8c66342cdfc15ade2fdc0633ca10b86a3eb37c68f408d3565a1498315fc018ce',
  content_v3_rules_human_style: 'd8c1435f32fd1a690ec5b79532c87a18e3f0b7529a94d5bdde050d80435f6d11',
  content_v3_rules_formatting: '41ae927867f72ad7eee0275af15b27779219a4ccd907e1d09960669ae7df34f4',
});
const OCT25_HASHES = new Set(Object.values(OCT25_SLOT_SHA256));

/**
 * R6 (27 Nov 2026): a stored value from before the changes of 23 Nov is superseded by the code text
 * (the 23 Nov canonical text) until migration 029 stores the new text. "From before" = still
 * labelled by migration 026, or byte for byte the 25 Oct canonical text under any label (found on
 * the production copy: the Planner holds the 25 Oct text under a panel label, "Version
 * 11/19/2026"). A real panel edit differs from both, so it still wins.
 */
export function supersededByCode(label: string | null | undefined, stored: string, code: string): boolean {
  if (stored === code) return false;
  return label === ARTIFACT_LABEL || OCT25_HASHES.has(sha256(stored));
}

export const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export interface ArtifactSlot {
  templateType: IPromptTemplate['templateType'];
  displayName: string;
  /** The canonical item(s) this slot holds, for the report. */
  canonical: string;
  /** The exact text the active version must hold. */
  expected: string;
  expectedSha256: string;
}

/** Every Exact slot, in the order of the canonical index. */
export function artifactSlots(): ArtifactSlot[] {
  const slot = (def: { templateType: string; displayName: string; fallback: string }, canonical: string): ArtifactSlot => ({
    templateType: def.templateType as IPromptTemplate['templateType'],
    displayName: def.displayName,
    canonical,
    expected: def.fallback,
    expectedSha256: sha256(def.fallback),
  });
  return [
    slot(V3_STEP_PROMPT_DEFS.title, 'P1.system'),
    slot(RESEARCH_PROMPT_DEF, 'P2.instructions'),
    slot(V3_STEP_PROMPT_DEFS.planner, 'P3.system'),
    slot(WRITER_PROMPT_DEFS.core, 'P4.core'),
    slot(BLUEPRINT_DIRECTIVES_DEF, 'B.openings + B.length_accents + B.closing + B.types + B.numbered + B.summary (30 keyed pieces, JSON)'),
    slot(NICHE_STANDARD_PIECE_DEF, 'N.proof → proof.standard'),
    slot(NICHE_REGULATED_PIECE_DEF, 'N.proof → proof.regulated'),
    slot(WRITER_PROMPT_DEFS.rules_seo, 'R.seo'),
    slot(WRITER_PROMPT_DEFS.rules_local_seo, 'R.local_seo'),
    slot(WRITER_PROMPT_DEFS.rules_no_invention, 'R.no_invention'),
    slot(WRITER_PROMPT_DEFS.rules_reader_first, 'R.reader_first'),
    slot(WRITER_PROMPT_DEFS.rules_human_style, 'R.human_style'),
    slot(WRITER_PROMPT_DEFS.rules_formatting, 'R.formatting'),
    slot(AUDIT_PROMPT_DEFS.cleanup, 'P5.system'),
    slot(AUDIT_PROMPT_DEFS.rules_audit, 'R.audit'),
    slot(AUDIT_PROMPT_DEFS.repair, 'P6.system'),
  ];
}

/** The subset of PromptManagementService the update needs (tests pass a fake). */
export interface ArtifactRegistry {
  getTemplateByName(name: string): Promise<IPromptTemplate | null>;
  createPromptTemplate(name: string, displayName: string, description: string, templateType: IPromptTemplate['templateType'], category: IPromptTemplate['category'], variables?: string[], isSystem?: boolean): Promise<IPromptTemplate>;
  getActiveVersion(templateId: string): Promise<IPromptVersion | null>;
  getTemplateVersions(templateId: string): Promise<IPromptVersion[]>;
  createTemplateVersion(templateId: string, data: { prompt: string; createdBy: string; label?: string; metadata?: { notes?: string } }): Promise<IPromptVersion>;
  activateTemplateVersion(templateId: string, versionId: string): Promise<IPromptVersion>;
}

export interface ArtifactUpdateEntry {
  templateType: string;
  canonical: string;
  before: { version: number; sha256: string; label: string | null } | null;
  action: 'already current' | 'replaced' | 'created' | 'would replace' | 'would create';
  backupVersion?: number;
  activeVersion?: number;
}

export interface ApplyOptions {
  dryRun?: boolean;
  createdBy?: string;
  /** Label of the new active version (default: migration 029's). */
  label?: string;
  /** Label of the one-time backup of the previous active value (default: migration 029's). */
  backupLabel?: string;
  /** For the version notes, e.g. "migration 029". */
  migration?: string;
  /** Only these templateTypes (default: every slot). */
  only?: string[];
}

export async function applyArtifactPrompts(svc: ArtifactRegistry, opts: ApplyOptions = {}): Promise<ArtifactUpdateEntry[]> {
  const createdBy = opts.createdBy ?? 'migration-029';
  const label = opts.label ?? NOV23_LABEL;
  const backupLabel = opts.backupLabel ?? NOV23_BACKUP_LABEL;
  const migration = opts.migration ?? 'migration 029';
  const report: ArtifactUpdateEntry[] = [];
  for (const s of artifactSlots().filter((x) => !opts.only || opts.only.includes(x.templateType))) {
    const template = await svc.getTemplateByName(s.templateType);
    const active = template ? await svc.getActiveVersion(template._id.toString()) : null;
    const before = active ? { version: active.version, sha256: sha256(active.prompt ?? ''), label: active.label ?? null } : null;
    const entry: ArtifactUpdateEntry = { templateType: s.templateType, canonical: s.canonical, before, action: 'already current' };
    if (active && before?.sha256 === s.expectedSha256) {
      entry.activeVersion = active.version;
      report.push(entry);
      continue;
    }
    if (opts.dryRun) {
      entry.action = template ? 'would replace' : 'would create';
      report.push(entry);
      continue;
    }
    let templateId: string;
    if (template) {
      templateId = template._id.toString();
    } else {
      // name = templateType: the prompts page filters on name (see prompt-seed.v3.ts).
      const created = await svc.createPromptTemplate(s.templateType, s.displayName, s.displayName, s.templateType, 'content_generation', [], true);
      templateId = created._id.toString();
    }
    if (active) {
      const versions = await svc.getTemplateVersions(templateId);
      const existing = versions.find((v) => v.label === backupLabel);
      if (existing) {
        entry.backupVersion = existing.version;
      } else {
        const backup = await svc.createTemplateVersion(templateId, {
          prompt: active.prompt,
          createdBy,
          label: backupLabel,
          metadata: { notes: `Active value (v${active.version}) before ${migration} applied the canonical text "${label}".` },
        });
        entry.backupVersion = backup.version;
      }
    }
    const next = await svc.createTemplateVersion(templateId, {
      prompt: s.expected,
      createdBy,
      label,
      metadata: { notes: `Canonical ${s.canonical} (sha256 ${s.expectedSha256}), applied by ${migration}.` },
    });
    await svc.activateTemplateVersion(templateId, next._id.toString());
    entry.action = template ? 'replaced' : 'created';
    entry.activeVersion = next.version;
    report.push(entry);
  }
  return report;
}

// ---------------------------------------------------------------- verify

export interface VerifyRow {
  id: string;
  slot: string;
  expected: string;
  effective: string;
  source: string;
  db: { version: number; sha256: string; label: string | null } | 'missing' | 'unavailable';
  status: 'MATCH' | 'DIFFERS';
  dbStatus: 'MATCH' | 'DIFFERS' | 'MISSING' | 'UNAVAILABLE';
}

/** What the live code uses per slot; every field resolved through the live resolvers. */
export interface EffectiveSources {
  title: { text: string; source: string };
  planner: { text: string; source: string };
  research: { text: string; source: string };
  writer: Record<WriterPart, { text: string; source: string }>;
  /** Cleanup core, Repair core and <rules_audit> (23 Nov). */
  audit: Record<AuditPart, { text: string; source: string }>;
  blueprintPieces: Readonly<Record<string, string>>;
  blueprintSource: string;
  standardPiece: string;
  regulatedPiece: string;
  /** Active stored value per templateType (or 'missing' / 'unavailable'). */
  db: Record<string, { version: number; text: string; label: string | null } | 'missing' | 'unavailable'>;
}

export function verifyArtifactPrompts(src: EffectiveSources): VerifyRow[] {
  const rows: VerifyRow[] = [];
  const dbFor = (templateType: string, expectedSha: string): Pick<VerifyRow, 'db' | 'dbStatus'> => {
    const d = src.db[templateType];
    if (d === 'missing' || d === undefined) return { db: 'missing', dbStatus: 'MISSING' };
    if (d === 'unavailable') return { db: 'unavailable', dbStatus: 'UNAVAILABLE' };
    const sha = sha256(d.text);
    return { db: { version: d.version, sha256: sha, label: d.label }, dbStatus: sha === expectedSha ? 'MATCH' : 'DIFFERS' };
  };
  const add = (id: string, slot: string, expected: string, effectiveText: string, source: string, dbSlot: string, dbExpectedSha: string) => {
    const effective = sha256(effectiveText);
    rows.push({ id, slot, expected, effective, source, status: effective === expected ? 'MATCH' : 'DIFFERS', ...dbFor(dbSlot, dbExpectedSha) });
  };
  const block = (id: keyof typeof CANONICAL_BLOCKS) => CANONICAL_BLOCKS[id].sha256;
  const piece = (k: keyof typeof CANONICAL_PIECES) => CANONICAL_PIECES[k].sha256;
  const writerSlot = (part: WriterPart) => WRITER_PROMPT_DEFS[part].templateType;
  const slotSha = (templateType: string) => artifactSlots().find((s) => s.templateType === templateType)!.expectedSha256;

  add('P1.system', V3_STEP_PROMPT_DEFS.title.templateType, block('P1.system'), src.title.text, src.title.source, V3_STEP_PROMPT_DEFS.title.templateType, block('P1.system'));
  add('P2.instructions', RESEARCH_PROMPT_DEF.templateType, block('P2.instructions'), src.research.text, src.research.source, RESEARCH_PROMPT_DEF.templateType, block('P2.instructions'));
  add('P3.system', V3_STEP_PROMPT_DEFS.planner.templateType, block('P3.system'), src.planner.text, src.planner.source, V3_STEP_PROMPT_DEFS.planner.templateType, block('P3.system'));
  add('P4.core', writerSlot('core'), block('P4.core'), src.writer.core.text, src.writer.core.source, writerSlot('core'), block('P4.core'));
  const rules: Array<[keyof typeof CANONICAL_BLOCKS, WriterPart]> = [
    ['R.seo', 'rules_seo'], ['R.local_seo', 'rules_local_seo'], ['R.no_invention', 'rules_no_invention'],
    ['R.reader_first', 'rules_reader_first'], ['R.human_style', 'rules_human_style'], ['R.formatting', 'rules_formatting'],
  ];
  for (const [id, part] of rules) add(id, writerSlot(part), block(id), src.writer[part].text, src.writer[part].source, writerSlot(part), block(id));
  // The assembled Writer system prompt: identical for every article (cache), built from the parts in use.
  const assembled = buildWriterSystem(Object.fromEntries(Object.entries(src.writer).map(([k, v]) => [k, v.text])) as Partial<Record<WriterPart, string>>);
  const assembledExpected = sha256(buildWriterSystem({
    core: CANONICAL_BLOCKS['P4.core'].text,
    ...Object.fromEntries(rules.map(([id, part]) => [part, CANONICAL_BLOCKS[id].text])),
  } as Partial<Record<WriterPart, string>>));
  rows.push({ id: 'Writer system (assembled)', slot: 'core + 6 rules blocks', expected: assembledExpected, effective: sha256(assembled), source: 'built per request', status: sha256(assembled) === assembledExpected ? 'MATCH' : 'DIFFERS', db: 'missing', dbStatus: 'MISSING' });
  // Cleanup (#11) and Repair (#12), 23 Nov: their cores, <rules_audit>, and the assembled systems.
  const auditRows: Array<[keyof typeof CANONICAL_BLOCKS, AuditPart]> = [['P5.system', 'cleanup'], ['R.audit', 'rules_audit'], ['P6.system', 'repair']];
  for (const [id, part] of auditRows) add(id, AUDIT_PROMPT_DEFS[part].templateType, block(id), src.audit[part].text, src.audit[part].source, AUDIT_PROMPT_DEFS[part].templateType, block(id));
  const rulesInUse = Object.fromEntries(rules.map(([, part]) => [part, src.writer[part].text]));
  const rulesCanonical = Object.fromEntries(rules.map(([id, part]) => [part, CANONICAL_BLOCKS[id].text]));
  for (const [name, build, core] of [
    ['Cleanup system (assembled)', buildCleanupSystem, 'cleanup'],
    ['Repair system (assembled)', buildRepairSystem, 'repair'],
  ] as const) {
    const eff = sha256(build({ ...rulesInUse, [core]: src.audit[core].text, rules_audit: src.audit.rules_audit.text }));
    const exp = sha256(build({ ...rulesCanonical, [core]: CANONICAL_BLOCKS[core === 'cleanup' ? 'P5.system' : 'P6.system'].text, rules_audit: CANONICAL_BLOCKS['R.audit'].text }));
    rows.push({ id: name, slot: 'core + 6 rules blocks + <rules_audit>', expected: exp, effective: eff, source: 'built per request', status: eff === exp ? 'MATCH' : 'DIFFERS', db: 'missing', dbStatus: 'MISSING' });
  }
  // Blueprint: each keyed piece, effective = the record the live code uses (DB if valid, else code).
  const bpDb = dbFor(BLUEPRINT_DIRECTIVES_DEF.templateType, slotSha(BLUEPRINT_DIRECTIVES_DEF.templateType));
  for (const [k, ck] of Object.entries(BLUEPRINT_PIECE_CANONICAL_KEYS)) {
    const eff = sha256(src.blueprintPieces[k] ?? '');
    rows.push({ id: ck, slot: `${BLUEPRINT_DIRECTIVES_DEF.templateType}.${k}`, expected: piece(ck), effective: eff, source: src.blueprintSource, status: eff === piece(ck) ? 'MATCH' : 'DIFFERS', ...bpDb });
  }
  add('proof.standard', NICHE_STANDARD_PIECE_DEF.templateType, piece('proof.standard'), src.standardPiece, 'niche settings', NICHE_STANDARD_PIECE_DEF.templateType, piece('proof.standard'));
  add('proof.regulated', NICHE_REGULATED_PIECE_DEF.templateType, piece('proof.regulated'), src.regulatedPiece, 'niche settings', NICHE_REGULATED_PIECE_DEF.templateType, piece('proof.regulated'));
  return rows;
}

/**
 * The blueprint record's effective pieces: the stored JSON when valid, else the code record. A
 * record still labelled by migration 026 is superseded by the code record (R6).
 */
export function effectiveBlueprintPieces(dbText: string | null, code: Readonly<Record<string, string>>, label?: string | null): { pieces: Readonly<Record<string, string>>; source: string } {
  if (dbText !== null && supersededByCode(label, dbText, JSON.stringify(code, null, 2))) return { pieces: code, source: 'fallback' };
  const parsed = parseBlueprintPieces(dbText);
  return parsed ? { pieces: parsed, source: 'db' } : { pieces: code, source: 'fallback' };
}
