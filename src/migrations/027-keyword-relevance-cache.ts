/**
 * Migration 027 — Keyword Finder relevance cache (change 1, Nathan, 23 Nov 2026)
 *
 *   npm run migrate:keyword-relevance-cache      (needs DATABASE_URL, same as the server)
 *   npm run --silent migrations:print            (prints the SQL to paste into Supabase)
 *
 * One row per (niche, business type, normalised keyword, prompt version): the relevance check's
 * judgement ("would a customer of this business search this?"), so the same search is never paid
 * for twice. The prompt version is part of the key, so editing the prompt starts a fresh cache.
 * Rows older than 90 days are ignored by the reader. Only the server touches this table, over its
 * direct connection as the owner; RLS with no policies keeps it off Supabase's public REST API.
 *
 * Without this table the Finder still works: the cache falls back to the process's memory.
 * Idempotent — safe to run more than once.
 */
import sql from '../data/db.js';

export const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS keyword_relevance_cache (
  cache_key        TEXT        PRIMARY KEY,
  niche            TEXT        NOT NULL DEFAULT '',
  business_type    TEXT        NOT NULL DEFAULT '',
  keyword          TEXT        NOT NULL,
  prompt_version   TEXT        NOT NULL,
  customer_search  BOOLEAN     NOT NULL,
  reason           TEXT        NOT NULL DEFAULT '',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS keyword_relevance_cache_created_idx ON keyword_relevance_cache (created_at);
ALTER TABLE keyword_relevance_cache ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS schema_migrations (
  id          TEXT        PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
INSERT INTO schema_migrations (id) VALUES ('027-keyword-relevance-cache') ON CONFLICT (id) DO NOTHING;
`;

/** Reverses 027. Only cached judgements are lost; the next search judges again. */
export const DOWN_SQL = `
DROP TABLE IF EXISTS keyword_relevance_cache;
DELETE FROM schema_migrations WHERE id = '027-keyword-relevance-cache';
`;

export async function up(): Promise<void> {
  await sql.unsafe(MIGRATION_SQL);
}

const invokedDirectly = process.argv[1] && process.argv[1].includes('027-keyword-relevance-cache');
if (invokedDirectly) {
  up()
    .then(async () => {
      console.log('✅ Migration 027 applied: keyword_relevance_cache created (or already existed).');
      await sql.end();
    })
    .catch(async (err) => {
      console.error('❌ Migration 027 failed:', err);
      try { await sql.end(); } catch (_) { /* ignore */ }
      process.exit(1);
    });
}
