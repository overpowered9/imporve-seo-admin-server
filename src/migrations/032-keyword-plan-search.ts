/**
 * Migration 032 — Keyword plans keep their full keyword list (26 Dec 2026)
 *
 *   npm run migrate:keyword-plan-search         (needs DATABASE_URL, same as the server)
 *   npm run --silent migrations:print           (prints the SQL to paste into Supabase)
 *
 *   keyword_plans.search   the whole search behind the plan, as the Keyword Finder returned it:
 *                          every keyword kept (ranked, with its figures, light and reason), the
 *                          near-me searches, and what was left out and why. Up to ~1,000 keywords.
 *
 * Before this, the full list lived only in the server's memory for the last 20 admin plans and was
 * lost on every restart. Until it is run, the server keeps doing that and says so once in the log.
 * Idempotent — safe to run more than once.
 */
import sql from '../data/db.js';

export const MIGRATION_SQL = `
ALTER TABLE keyword_plans ADD COLUMN IF NOT EXISTS search JSONB;

CREATE TABLE IF NOT EXISTS schema_migrations (
  id          TEXT        PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
INSERT INTO schema_migrations (id) VALUES ('032-keyword-plan-search') ON CONFLICT (id) DO NOTHING;
`;

/** Reverses 032. Every plan's saved keyword list is lost (the plans and their pages stay). */
export const DOWN_SQL = `
ALTER TABLE keyword_plans DROP COLUMN IF EXISTS search;
DELETE FROM schema_migrations WHERE id = '032-keyword-plan-search';
`;

export async function up(): Promise<void> {
  await sql.unsafe(MIGRATION_SQL);
}

const invokedDirectly = process.argv[1] && process.argv[1].includes('032-keyword-plan-search');
if (invokedDirectly) {
  up()
    .then(async () => {
      console.log('✅ Migration 032 applied: keyword_plans.search added (or already there).');
      await sql.end();
    })
    .catch(async (err) => {
      console.error('❌ Migration 032 failed:', err);
      try { await sql.end(); } catch (_) { /* ignore */ }
      process.exit(1);
    });
}
