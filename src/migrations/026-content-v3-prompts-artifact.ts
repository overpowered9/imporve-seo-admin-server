/**
 * Migration 026 — Content v3 prompts = the lead's canonical artifact (MongoDB prompt registry)
 *
 *   npm run migrate:v3-prompts-artifact              dry run: lists what would change, writes nothing
 *   npm run migrate:v3-prompts-artifact -- --apply   applies it
 *
 * Needs MONGODB_URI (same as the server). Unlike 022–025 this is not SQL: the prompt registry lives
 * in MongoDB, so `npm run migrations:print` does not list it.
 *
 * WHAT IT DOES, per Exact slot of CONTENT_V3_PROMPTS_CANONICAL.md (see prompt-artifact.ts):
 *   - the active version already hashes to the canonical text → nothing ("already current");
 *   - otherwise the active value is copied once into a version labelled "pre-artifact-2026-11"
 *     (the backup), the canonical text becomes a new version labelled
 *     "content-v3 artifact 2026-11-23", and that version is activated;
 *   - a missing template is created with the canonical text as its first active version.
 * Nothing is deleted. Idempotent: a second run reports every slot "already current" and writes
 * nothing. There is no prompt cache to clear: the server reads the active version per call
 * (prompt-management.service.ts), and the plugin stores no prompt text.
 *
 * SUPERSEDED (27 Nov 2026) by migration 029, which stores the text with "Content v3: changes to
 * apply" (23 Nov) applied. Run 029 on any site; 026 is kept for its history and backups.
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { PromptManagementService } from '../services/prompt-management.service.js';
import { applyArtifactPrompts, ARTIFACT_BACKUP_LABEL, ARTIFACT_LABEL } from '../services/content-v3/prompt-artifact.js';

async function main(): Promise<void> {
  dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);
  const apply = process.argv.includes('--apply');
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is not set');
    process.exit(1);
  }
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20_000 });
  try {
    // 27 Nov 2026: the slot texts are now the 23 Nov text; migration 029 stores them under its own
    // labels. This migration keeps its 23 Nov labels so its backups stay recognisable.
    const report = await applyArtifactPrompts(new PromptManagementService(), { dryRun: !apply, createdBy: 'migration-026', label: ARTIFACT_LABEL, backupLabel: ARTIFACT_BACKUP_LABEL, migration: 'migration 026' });
    console.log(`migration 026 (${apply ? 'APPLIED' : 'dry run; add --apply to write'}):`);
    for (const r of report) {
      const before = r.before ? `v${r.before.version} ${r.before.sha256.slice(0, 12)}${r.before.label ? ` "${r.before.label}"` : ''}` : 'no active version';
      const after = r.activeVersion !== undefined ? ` -> active v${r.activeVersion}` : '';
      const backup = r.backupVersion !== undefined ? ` (backup v${r.backupVersion})` : '';
      console.log(`  ${r.templateType.padEnd(36)} ${r.action.padEnd(15)} ${before}${after}${backup}`);
    }
    const changed = report.filter((r) => r.action !== 'already current').length;
    console.log(`${changed} of ${report.length} slots ${apply ? 'changed' : 'would change'}.`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(`migration 026 failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
