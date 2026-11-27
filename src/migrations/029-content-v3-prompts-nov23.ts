/**
 * Migration 029 — Content v3 prompts = the canonical text with "Content v3: changes to apply"
 * (Nathan, 23 Nov 2026) applied (MongoDB prompt registry)
 *
 *   npm run migrate:v3-prompts-nov23              dry run: lists what would change, writes nothing
 *   npm run migrate:v3-prompts-nov23 -- --apply   applies it
 *
 * Needs MONGODB_URI (same as the server). Like 026 this is not SQL: `npm run migrations:print` does
 * not list it.
 *
 * WHAT IT DOES, per Exact slot (prompt-artifact.ts artifactSlots(): the 13 slots of 026, plus
 * Cleanup in content_v3_humanize, <rules_audit> in content_v3_rules_audit and Repair in
 * content_v3_repair):
 *   - the active version already hashes to the 23 Nov text → nothing ("already current");
 *   - otherwise the active value is copied once into a version labelled "pre-changes-2026-11-23"
 *     (the backup; content_v3_humanize's legacy humanizer text is kept this way), the 23 Nov text
 *     becomes a new version labelled "content-v3 changes 2026-11-23", and that version is activated;
 *   - a missing template is created with the 23 Nov text as its first active version.
 * Nothing is deleted. Idempotent: a second run reports every slot "already current" and writes
 * nothing. Exits 1 when any slot fails; a failed slot keeps its previous active version, and a
 * re-run continues from where it stopped.
 *
 * Until it runs, the server already sends the 23 Nov text: a stored value still labelled by 026 is
 * superseded by the code text (supersededByCode, R6), and Cleanup/Repair fall back to code.
 * Afterwards `npm run prompts:verify -- --strict` exits 0.
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { PromptManagementService } from '../services/prompt-management.service.js';
import { applyArtifactPrompts, artifactSlots, type ArtifactUpdateEntry } from '../services/content-v3/prompt-artifact.js';

async function main(): Promise<void> {
  dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);
  const apply = process.argv.includes('--apply');
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is not set');
    process.exit(1);
  }
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20_000 });
  let failed = 0;
  try {
    const svc = new PromptManagementService();
    const report: Array<ArtifactUpdateEntry | { templateType: string; error: string }> = [];
    // One slot at a time, so one failing slot never stops the others.
    for (const slot of artifactSlots()) {
      try {
        const [entry] = await applyArtifactPrompts(svc, { dryRun: !apply, only: [slot.templateType] });
        report.push(entry);
      } catch (e) {
        failed++;
        report.push({ templateType: slot.templateType, error: e instanceof Error ? e.message : String(e) });
      }
    }
    console.log(`migration 029 (${apply ? 'APPLIED' : 'dry run; add --apply to write'}):`);
    for (const r of report) {
      if ('error' in r) {
        console.log(`  ${r.templateType.padEnd(36)} ERROR           ${r.error}`);
        continue;
      }
      const before = r.before ? `v${r.before.version} ${r.before.sha256.slice(0, 12)}${r.before.label ? ` "${r.before.label}"` : ''}` : 'no active version';
      const after = r.activeVersion !== undefined ? ` -> active v${r.activeVersion}` : '';
      const backup = r.backupVersion !== undefined ? ` (backup v${r.backupVersion})` : '';
      console.log(`  ${r.templateType.padEnd(36)} ${r.action.padEnd(15)} ${before}${after}${backup}`);
    }
    const changed = report.filter((r) => !('error' in r) && r.action !== 'already current').length;
    console.log(`${changed} of ${report.length} slots ${apply ? 'changed' : 'would change'}${failed ? `; ${failed} FAILED` : ''}.`);
  } finally {
    await mongoose.disconnect();
  }
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`migration 029 failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
