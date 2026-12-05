/**
 * Migration 030 — Keyword Finder search log (5 Dec 2026)
 *
 *   npm run migrate:keyword-finder-searches     (needs DATABASE_URL, same as the server)
 *   npm run --silent migrations:print           (prints the SQL to paste into Supabase)
 *
 * One row per Keyword Finder search, admin panel or plugin site: what was asked (seed, town, the
 * business), where the volumes came from, what it cost (DataForSEO by step, and the relevance
 * check's model cost), and what it recommended (the kept rows with their verdicts, compact).
 *
 * WHY THIS EXISTS
 * Until now a search left one log line and nothing else, so three things could not be done:
 *   - price searches from data instead of reading logs (cost per search, per step, per day);
 *   - replay real searches when testing a pipeline change (the town-discovery test had to build
 *     its own set because there was no history);
 *   - check later whether recommended keywords ranked, which is what the verdict thresholds must
 *     eventually be tuned against (with the rank tracker, 025).
 *
 * A failed search is recorded too (status 'error'), with its cost unknown (null): the money a
 * failed search spent is in the `[dataforseo]` log lines, not in the service result.
 *
 * Only the server touches this table, over its direct connection as the owner; RLS with no
 * policies keeps it off Supabase's public REST API.
 *
 * Without this table the Finder still works: the log keeps recent searches in the process's
 * memory and says so once. Idempotent — safe to run more than once.
 */
import sql from '../data/db.js';

export const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS keyword_finder_searches (
  id                       BIGSERIAL     PRIMARY KEY,
  created_at               TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  source                   TEXT          NOT NULL CHECK (source IN ('admin', 'site')),
  website_id               INTEGER,
  user_id                  INTEGER,
  seed                     TEXT          NOT NULL,
  country_iso              TEXT          NOT NULL,
  requested_town           TEXT,
  requested_location_code  INTEGER,
  level_used_code          INTEGER,
  level_used_name          TEXT,
  volume_scope             TEXT,
  mode                     TEXT          NOT NULL,
  list_limit               INTEGER,
  serp_check               TEXT          NOT NULL,
  business                 JSONB,
  status                   TEXT          NOT NULL CHECK (status IN ('ok', 'error')),
  error_code               TEXT,
  returned                 INTEGER,
  near_me                  INTEGER,
  dropped                  INTEGER,
  unchecked                INTEGER,
  no_data                  INTEGER,
  serp_checked             INTEGER,
  dataforseo_cost_usd      NUMERIC(12,6),
  ai_cost_usd              NUMERIC(12,6),
  cost_breakdown           JSONB,
  relevance_prompt         TEXT,
  duration_ms              INTEGER,
  results                  JSONB
);
CREATE INDEX IF NOT EXISTS keyword_finder_searches_created_idx ON keyword_finder_searches (created_at DESC);
CREATE INDEX IF NOT EXISTS keyword_finder_searches_website_idx ON keyword_finder_searches (website_id, created_at DESC);
ALTER TABLE keyword_finder_searches ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS schema_migrations (
  id          TEXT        PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
INSERT INTO schema_migrations (id) VALUES ('030-keyword-finder-searches') ON CONFLICT (id) DO NOTHING;
`;

/** Reverses 030. The search history is lost. */
export const DOWN_SQL = `
DROP TABLE IF EXISTS keyword_finder_searches;
DELETE FROM schema_migrations WHERE id = '030-keyword-finder-searches';
`;

export async function up(): Promise<void> {
  await sql.unsafe(MIGRATION_SQL);
}

const invokedDirectly = process.argv[1] && process.argv[1].includes('030-keyword-finder-searches');
if (invokedDirectly) {
  up()
    .then(async () => {
      console.log('✅ Migration 030 applied: keyword_finder_searches created (or already existed).');
      await sql.end();
    })
    .catch(async (err) => {
      console.error('❌ Migration 030 failed:', err);
      try { await sql.end(); } catch (_) { /* ignore */ }
      process.exit(1);
    });
}
