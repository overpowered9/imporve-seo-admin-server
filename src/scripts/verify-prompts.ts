/**
 * npm run prompts:verify [-- --json] [-- --strict]
 *
 * For every Exact item of CONTENT_V3_PROMPTS_CANONICAL.md: the sha256 of the text the product
 * EFFECTIVELY uses — resolved through the same live resolvers the requests use, guards and
 * fallbacks included — next to the expected canonical sha256 (embedded in
 * canonical-prompts.generated.ts), with MATCH or DIFFERS, plus the stored active DB value.
 * Exits 1 when any effective text DIFFERS. With --strict, a stored value that is missing or
 * differs fails too (use after migration 026).
 *
 * Reads MongoDB only (MONGODB_URI); writes nothing. Without MONGODB_URI, or when Mongo is
 * unreachable, the DB column says so and the effective texts are the in-code ones.
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { PromptManagementService } from '../services/prompt-management.service.js';
import { liveStepPromptResolver } from '../services/content-v3-steps/steps.default.js';
import { V3_STEP_PROMPT_DEFS } from '../services/content-v3-steps/prompts.js';
import { liveResearchInstructions } from '../services/research/research.default.js';
import { liveAuditParts, liveWriterParts } from '../services/writer/article.default.js';
import { BLUEPRINT_DIRECTIVES_DEF, BLUEPRINT_PIECES_V1 } from '../services/blueprint/pieces.js';
import { liveNicheSettings } from '../services/niche-profile/niche-profile.default.js';
import { CANONICAL_SOURCE_SHA256 } from '../services/content-v3/canonical-prompts.generated.js';
import { artifactSlots, effectiveBlueprintPieces, verifyArtifactPrompts, type EffectiveSources, type VerifyRow } from '../services/content-v3/prompt-artifact.js';

export async function collectEffectiveSources(svc: PromptManagementService, mongoUp: boolean): Promise<EffectiveSources> {
  const db: EffectiveSources['db'] = {};
  for (const s of artifactSlots()) {
    if (!mongoUp) { db[s.templateType] = 'unavailable'; continue; }
    try {
      const v = await svc.getPromptWithVersion(s.templateType);
      db[s.templateType] = { version: v.version, text: v.text, label: v.label };
    } catch {
      db[s.templateType] = 'missing';
    }
  }
  const resolve = liveStepPromptResolver(svc);
  const [title, planner, research, writer, niche, audit] = await Promise.all([
    resolve(V3_STEP_PROMPT_DEFS.title),
    resolve(V3_STEP_PROMPT_DEFS.planner),
    liveResearchInstructions(svc),
    liveWriterParts(svc, () => undefined),
    liveNicheSettings(svc),
    liveAuditParts(svc, () => undefined),
  ]);
  const bpDb = db[BLUEPRINT_DIRECTIVES_DEF.templateType];
  const bp = effectiveBlueprintPieces(typeof bpDb === 'object' ? bpDb.text : null, BLUEPRINT_PIECES_V1, typeof bpDb === 'object' ? bpDb.label : null);
  return {
    title: { text: title.text, source: title.source === 'db' ? `db v${title.dbVersion}` : 'code' },
    planner: { text: planner.text, source: planner.source === 'db' ? `db v${planner.dbVersion}` : 'code' },
    research: { text: research.text, source: research.source === 'db' ? `db v${research.dbVersion}` : 'code' },
    writer: Object.fromEntries(Object.entries(writer).map(([k, v]) => [k, { text: v.text, source: v.source === 'db' ? `db v${v.dbVersion}` : 'code' }])) as EffectiveSources['writer'],
    audit: Object.fromEntries(Object.entries(audit).map(([k, v]) => [k, { text: v.text, source: v.source === 'db' ? `db v${v.dbVersion}` : 'code' }])) as EffectiveSources['audit'],
    blueprintPieces: bp.pieces,
    blueprintSource: bp.source === 'db' ? 'db' : 'code',
    standardPiece: niche.standardPiece,
    regulatedPiece: niche.regulatedPiece,
    db,
  };
}

export function formatRows(rows: VerifyRow[]): string {
  const dbCell = (r: VerifyRow) => (typeof r.db === 'object' ? `v${r.db.version} ${r.db.sha256.slice(0, 12)} ${r.dbStatus}` : r.dbStatus);
  const lines = [
    `${'ID'.padEnd(32)} ${'expected'.padEnd(12)} ${'effective'.padEnd(12)} ${'status'.padEnd(8)} ${'source'.padEnd(10)} stored (DB)`,
    ...rows.map((r) => `${r.id.padEnd(32)} ${r.expected.slice(0, 12)} ${r.effective.slice(0, 12)} ${r.status.padEnd(8)} ${r.source.padEnd(10)} ${dbCell(r)}`),
  ];
  return lines.join('\n');
}

async function main(): Promise<void> {
  dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);
  const json = process.argv.includes('--json');
  const strict = process.argv.includes('--strict');
  let mongoUp = false;
  if (process.env.MONGODB_URI) {
    try {
      await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15_000 });
      mongoUp = true;
    } catch {
      mongoUp = false;
    }
  }
  try {
    const rows = verifyArtifactPrompts(await collectEffectiveSources(new PromptManagementService(), mongoUp));
    const differs = rows.filter((r) => r.status === 'DIFFERS');
    const dbBad = rows.filter((r) => r.dbStatus === 'DIFFERS' || r.dbStatus === 'MISSING' || r.dbStatus === 'UNAVAILABLE').filter((r) => !r.id.endsWith('(assembled)'));
    if (json) {
      console.log(JSON.stringify({ canonical_source_sha256: CANONICAL_SOURCE_SHA256, mongo: mongoUp ? 'connected' : 'unavailable', rows, effective_differs: differs.length, stored_not_matching: dbBad.length }, null, 2));
    } else {
      console.log(`Content v3 prompts vs CONTENT_V3_PROMPTS_CANONICAL.md (sha256 ${CANONICAL_SOURCE_SHA256.slice(0, 12)}…); MongoDB ${mongoUp ? 'connected' : 'not available'}\n`);
      console.log(formatRows(rows));
      console.log(`\nEffective: ${rows.length - differs.length} MATCH, ${differs.length} DIFFERS. Stored: ${rows.filter((r) => !r.id.endsWith('(assembled)')).length - dbBad.length} MATCH, ${dbBad.length} missing or different${strict ? ' (--strict: these fail)' : ' (informational; --strict makes them fail)'}.`);
    }
    if (differs.length || (strict && dbBad.length)) process.exitCode = 1;
  } finally {
    if (mongoUp) await mongoose.disconnect();
  }
}

const isMain = process.argv[1] && /verify-prompts\.ts$/.test(process.argv[1]);
if (isMain) {
  main().catch((err) => {
    console.error(`prompts:verify failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
