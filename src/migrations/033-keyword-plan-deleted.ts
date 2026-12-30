/**
 * Migration 033 — Keyword plans can be deleted (31 Dec 2026)
 *
 *   npm run migrate:keyword-plan-deleted      (needs DATABASE_URL, same as the server)
 *   npm run --silent migrations:print         (prints the SQL to paste into Supabase)
 *
 *   keyword_plans.deleted_at   set when the customer deletes a plan in the plugin. The plan and its
 *                              pages are kept (costs, credits, which article came from which page)
 *                              but are no longer shown or listed anywhere.
 *
 * Until it is run, plans cannot be deleted (the plugin says so) and everything else works as before.
 * Idempotent — safe to run more than once.
 */
import sql from '../data/db.js';

export const MIGRATION_SQL = `
ALTER TABLE keyword_plans ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS keyword_plans_live_website_idx ON keyword_plans (website_id, created_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS schema_migrations (
  id          TEXT        PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
INSERT INTO schema_migrations (id) VALUES ('033-keyword-plan-deleted') ON CONFLICT (id) DO NOTHING;
`;

/** Reverses 033. Deleted plans show again. */
export const DOWN_SQL = `
DROP INDEX IF EXISTS keyword_plans_live_website_idx;
ALTER TABLE keyword_plans DROP COLUMN IF EXISTS deleted_at;
DELETE FROM schema_migrations WHERE id = '033-keyword-plan-deleted';
`;

export async function up(): Promise<void> {
  await sql.unsafe(MIGRATION_SQL);
}

const invokedDirectly = process.argv[1] && process.argv[1].includes('033-keyword-plan-deleted');
if (invokedDirectly) {
  up()
    .then(async () => {
      console.log('✅ Migration 033 applied: keyword_plans.deleted_at added (or already there).');
      await sql.end();
    })
    .catch(async (err) => {
      console.error('❌ Migration 033 failed:', err);
      try { await sql.end(); } catch (_) { /* ignore */ }
      process.exit(1);
    });
}
