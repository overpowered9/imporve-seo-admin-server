import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ARTIFACT_BACKUP_LABEL, ARTIFACT_LABEL, applyArtifactPrompts, artifactSlots, sha256, verifyArtifactPrompts, type ArtifactRegistry, type EffectiveSources } from './prompt-artifact.js';
import { CANONICAL_BLOCKS } from './canonical-prompts.generated.js';
import { TITLE_SYSTEM_V1, PLANNER_SYSTEM_V1, V3_STEP_PROMPT_DEFS } from '../content-v3-steps/prompts.js';
import { RESEARCH_INSTRUCTIONS_V1 } from '../research/prompt.js';
import { WRITER_PROMPT_DEFS } from '../writer/prompt.js';
import { BLUEPRINT_PIECES_V1 } from '../blueprint/pieces.js';
import { NICHE_REGULATED_PIECE_V1, NICHE_STANDARD_PIECE_V1 } from '../niche-profile/pieces.js';
import { liveStepPromptResolver } from '../content-v3-steps/steps.default.js';

/** In-memory registry with the PromptManagementService semantics the update relies on. */
function fakeRegistry(seed: Record<string, Array<{ prompt: string; label?: string; active?: boolean }>> = {}) {
  let id = 0;
  const templates: any[] = [];
  const versions: any[] = [];
  const oid = () => { const v = String(++id); return { toString: () => v, v }; };
  const svc: ArtifactRegistry & { versions: any[]; templates: any[] } = {
    versions, templates,
    async getTemplateByName(name) { return templates.find((t) => t.name === name) ?? null; },
    async createPromptTemplate(name, displayName, _d, templateType) { const t = { _id: oid(), name, displayName, templateType }; templates.push(t); return t as any; },
    async getActiveVersion(tid) { return versions.filter((v) => v.templateId === tid && v.isActive).sort((a, b) => b.version - a.version)[0] ?? null; },
    async getTemplateVersions(tid) { return versions.filter((v) => v.templateId === tid); },
    async createTemplateVersion(tid, d) { const n = Math.max(0, ...versions.filter((v) => v.templateId === tid).map((v) => v.version)) + 1; const v = { _id: oid(), templateId: tid, version: n, prompt: d.prompt, label: d.label, isActive: false }; versions.push(v); return v as any; },
    async activateTemplateVersion(tid, vid) { for (const v of versions) if (v.templateId === tid) v.isActive = v._id.toString() === vid; return versions.find((v) => v._id.toString() === vid); },
  };
  for (const [type, vs] of Object.entries(seed)) {
    const t = { _id: oid(), name: type, displayName: type, templateType: type }; templates.push(t);
    vs.forEach((v, i) => versions.push({ _id: oid(), templateId: t._id.toString(), version: i + 1, prompt: v.prompt, label: v.label, isActive: !!v.active }));
  }
  return svc;
}

describe('migration 026: applyArtifactPrompts', () => {
  test('dry run writes nothing; apply backs up the old active value once, activates the canonical text, creates missing slots', async () => {
    const svc = fakeRegistry({
      content_v3_system: [{ prompt: 'LEGACY WRITER ===META_JSON===', active: true }],
      content_v3_intelligence: [{ prompt: 'legacy intelligence', active: false }, { prompt: PLANNER_SYSTEM_V1, active: true }],
    });
    const dry = await applyArtifactPrompts(svc, { dryRun: true });
    assert.equal(svc.versions.length, 3, 'dry run wrote nothing');
    assert.equal(dry.find((r) => r.templateType === 'content_v3_system')!.action, 'would replace');
    assert.equal(dry.find((r) => r.templateType === 'content_v3_title')!.action, 'would create');
    assert.equal(dry.find((r) => r.templateType === 'content_v3_intelligence')!.action, 'already current');

    const first = await applyArtifactPrompts(svc);
    const core = first.find((r) => r.templateType === 'content_v3_system')!;
    assert.equal(core.action, 'replaced');
    const tid = svc.templates.find((t) => t.name === 'content_v3_system')._id.toString();
    const backup = svc.versions.find((v) => v.templateId === tid && v.label === ARTIFACT_BACKUP_LABEL);
    assert.equal(backup.prompt, 'LEGACY WRITER ===META_JSON===', 'old value kept as the backup');
    assert.equal(backup.isActive, false);
    const active = (await svc.getActiveVersion(tid))!;
    assert.equal(active.prompt, WRITER_PROMPT_DEFS.core.fallback);
    assert.equal(active.label, ARTIFACT_LABEL);
    assert.equal(first.filter((r) => r.action === 'created').length, artifactSlots().length - 2);

    const before = svc.versions.length;
    const second = await applyArtifactPrompts(svc);
    assert.ok(second.every((r) => r.action === 'already current'), 'idempotent');
    assert.equal(svc.versions.length, before, 'second run wrote nothing');
  });

  test('a slot edited after the migration is replaced again, and the first backup is not duplicated', async () => {
    const svc = fakeRegistry({ content_v3_seo_rules: [{ prompt: 'three-line rule', active: true }] });
    await applyArtifactPrompts(svc);
    const tid = svc.templates.find((t) => t.name === 'content_v3_seo_rules')._id.toString();
    const edited = await svc.createTemplateVersion(tid, { prompt: 'panel edit', createdBy: 'admin' });
    await svc.activateTemplateVersion(tid, edited._id.toString());
    const r = await applyArtifactPrompts(svc);
    assert.equal(r.find((x) => x.templateType === 'content_v3_seo_rules')!.action, 'replaced');
    assert.equal(svc.versions.filter((v) => v.templateId === tid && v.label === ARTIFACT_BACKUP_LABEL).length, 1);
  });
});

function codeSources(over: Partial<EffectiveSources> = {}): EffectiveSources {
  const writer = Object.fromEntries(Object.entries(WRITER_PROMPT_DEFS).map(([k, d]) => [k, { text: d.fallback, source: 'code' }])) as EffectiveSources['writer'];
  return {
    title: { text: TITLE_SYSTEM_V1, source: 'code' },
    planner: { text: PLANNER_SYSTEM_V1, source: 'code' },
    research: { text: RESEARCH_INSTRUCTIONS_V1, source: 'code' },
    writer,
    blueprintPieces: BLUEPRINT_PIECES_V1,
    blueprintSource: 'code',
    standardPiece: NICHE_STANDARD_PIECE_V1,
    regulatedPiece: NICHE_REGULATED_PIECE_V1,
    db: {},
    ...over,
  };
}

describe('prompts:verify rows', () => {
  test('the code texts MATCH every Exact item, the assembled Writer system and all 28 blueprint pieces', () => {
    const rows = verifyArtifactPrompts(codeSources());
    assert.equal(rows.length, 41);
    assert.deepEqual(rows.filter((r) => r.status !== 'MATCH').map((r) => r.id), []);
    assert.equal(rows.find((r) => r.id === 'P3.system')!.expected, CANONICAL_BLOCKS['P3.system'].sha256);
  });

  test('one changed character is a DIFFERS on its row and on the assembled Writer system; DB status is reported', () => {
    const src = codeSources();
    src.writer.rules_formatting = { text: `${src.writer.rules_formatting.text} `, source: 'db v2' };
    src.db = { content_v3_rules_formatting: { version: 2, text: src.writer.rules_formatting.text, label: null } };
    const rows = verifyArtifactPrompts(src);
    assert.deepEqual(rows.filter((r) => r.status === 'DIFFERS').map((r) => r.id).sort(), ['R.formatting', 'Writer system (assembled)']);
    assert.equal(rows.find((r) => r.id === 'R.formatting')!.dbStatus, 'DIFFERS');
    assert.equal(rows.find((r) => r.id === 'P1.system')!.dbStatus, 'MISSING');
    assert.equal(sha256(src.writer.rules_formatting.text) !== CANONICAL_BLOCKS['R.formatting'].sha256, true);
  });
});

describe('Q-J guard: the Planner slot never sends a non-Planner text', () => {
  test('legacy text in content_v3_intelligence falls back to the canonical Planner; the canonical text is used from the DB', async () => {
    const svc = (text: string) => ({ getPromptWithVersion: async () => ({ text, version: 7, versionId: 'x', label: null }) }) as any;
    const legacy = await liveStepPromptResolver(svc('Analyse the keyword and return JSON with audience and lsi.'))(V3_STEP_PROMPT_DEFS.planner);
    assert.equal(legacy.source, 'fallback');
    assert.equal(legacy.text, PLANNER_SYSTEM_V1);
    const good = await liveStepPromptResolver(svc(PLANNER_SYSTEM_V1))(V3_STEP_PROMPT_DEFS.planner);
    assert.equal(good.source, 'db');
    assert.equal(good.dbVersion, 7);
    // The Title slot has no contract: a DB value is used as stored.
    const title = await liveStepPromptResolver(svc('Edited title prompt'))(V3_STEP_PROMPT_DEFS.title);
    assert.equal(title.source, 'db');
  });
});
