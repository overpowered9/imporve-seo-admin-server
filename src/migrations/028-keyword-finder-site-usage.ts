/**
 * Migration 028 — Keyword Finder daily searches per site (D13, Waleed, 23 Nov 2026)
 *
 *   npm run migrate:keyword-finder-site-usage    (needs DATABASE_URL, same as the server)
 *   npm run --silent migrations:print            (prints the SQL to paste into Supabase)
 *
 * One row per (website, UTC day): how many Keyword Finder searches the site's user view ran. A
 * search costs us about $0.16 of DataForSEO plus the relevance check, and keyword lists are free,
 * so the plugin route is capped per site per day (KEYWORD_FINDER_SITE_DAILY_LIMIT, default 5).
 * The slot is taken by one conditional upsert (the same pattern as keyword_daily_usage, 019), so
 * two clicks landing together cannot both take the last one. Only the server touches this table,
 * over its direct connection as the owner; RLS with no policies keeps it off the public REST API.
 *
 * Without this table the cap still holds per server process (memory), and the log says so.
 * Idempotent — safe to run more than once.
 */
import sql from '../data/db.js';

export const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS keyword_finder_site_usage (
  website_id  INTEGER     NOT NULL,
  usage_date  DATE        NOT NULL,
  used        INTEGER     NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (website_id, usage_date)
);
ALTER TABLE keyword_finder_site_usage ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS schema_migrations (
  id          TEXT        PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
INSERT INTO schema_migrations (id) VALUES ('028-keyword-finder-site-usage') ON CONFLICT (id) DO NOTHING;
`;

/** Reverses 028. Only today's counters are lost. */
export const DOWN_SQL = `
DROP TABLE IF EXISTS keyword_finder_site_usage;
DELETE FROM schema_migrations WHERE id = '028-keyword-finder-site-usage';
`;

export async function up(): Promise<void> {
  await sql.unsafe(MIGRATION_SQL);
}

const invokedDirectly = process.argv[1] && process.argv[1].includes('028-keyword-finder-site-usage');
if (invokedDirectly) {
  up()
    .then(async () => {
      console.log('✅ Migration 028 applied: keyword_finder_site_usage created (or already existed).');
      await sql.end();
    })
    .catch(async (err) => {
      console.error('❌ Migration 028 failed:', err);
      try { await sql.end(); } catch (_) { /* ignore */ }
      process.exit(1);
    });
}
