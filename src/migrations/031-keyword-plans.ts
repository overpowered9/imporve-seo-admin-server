/**
 * Migration 031 — Keyword plans (22 Dec 2026, docs/KEYWORD_ALGORITHM.md "Saved plans")
 *
 *   npm run migrate:keyword-plans               (needs DATABASE_URL, same as the server)
 *   npm run --silent migrations:print           (prints the SQL to paste into Supabase)
 *
 *   keyword_plans        one row per plan (one search): who, which site, the service area used,
 *                        status of the background run, credits charged, cost, a link to the search
 *                        log row (030) when it exists
 *   keyword_plan_items   one row per page in the plan: page type, main and supporting keywords,
 *                        Local demand label, score parts, outline, local details, and what became of
 *                        it (suggested / generated / published / dismissed), with the generation
 *                        (user_generations) and the rank target (025) it led to
 *   keyword_serp_cache   page-one checks shared between plans and users: keyword + where + device,
 *                        kept 7 days
 *
 * Only the server touches these tables, over its direct connection as the owner; RLS with no
 * policies keeps them off Supabase's public REST API. Idempotent — safe to run more than once.
 */
import sql from '../data/db.js';

export const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS keyword_plans (
  id                 BIGSERIAL     PRIMARY KEY,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  finished_at        TIMESTAMPTZ,
  user_id            INTEGER       NOT NULL,
  website_id         INTEGER       NOT NULL,
  seed               TEXT          NOT NULL,
  country_iso        TEXT          NOT NULL,
  service_area       JSONB         NOT NULL,
  area_label         TEXT,
  business           JSONB,
  status             TEXT          NOT NULL CHECK (status IN ('running', 'ready', 'failed')),
  stage              TEXT,
  error              TEXT,
  credits_charged    INTEGER       NOT NULL DEFAULT 0,
  credits_refunded   BOOLEAN       NOT NULL DEFAULT FALSE,
  dataforseo_cost_usd NUMERIC(12,6),
  ai_cost_usd        NUMERIC(12,6),
  search_id          BIGINT,
  rank_location_code INTEGER,
  stats              JSONB
);
CREATE INDEX IF NOT EXISTS keyword_plans_website_idx ON keyword_plans (website_id, created_at DESC);
CREATE INDEX IF NOT EXISTS keyword_plans_user_idx ON keyword_plans (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS keyword_plans_running_idx ON keyword_plans (status) WHERE status = 'running';
ALTER TABLE keyword_plans ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS keyword_plan_items (
  id                 BIGSERIAL     PRIMARY KEY,
  plan_id            BIGINT        NOT NULL REFERENCES keyword_plans(id) ON DELETE CASCADE,
  position           INTEGER       NOT NULL,
  page_type          TEXT          NOT NULL CHECK (page_type IN ('service', 'local_article', 'wider_article')),
  main_keyword       TEXT          NOT NULL,
  supporting         JSONB         NOT NULL DEFAULT '[]'::jsonb,
  demand_label       TEXT          NOT NULL,
  demand             INTEGER,
  score              NUMERIC(14,4),
  score_parts        JSONB,
  chance             NUMERIC(5,3),
  outline            JSONB         NOT NULL DEFAULT '[]'::jsonb,
  local_details      JSONB         NOT NULL DEFAULT '[]'::jsonb,
  map_firms          JSONB         NOT NULL DEFAULT '[]'::jsonb,
  ai_summary         BOOLEAN       NOT NULL DEFAULT FALSE,
  checked            BOOLEAN       NOT NULL DEFAULT FALSE,
  refresh            BOOLEAN       NOT NULL DEFAULT FALSE,
  status             TEXT          NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested', 'generated', 'published', 'dismissed')),
  generation_id      INTEGER,
  generated_at       TIMESTAMPTZ,
  published_url      TEXT,
  published_at       TIMESTAMPTZ,
  rank_target_id     INTEGER,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (plan_id, position)
);
CREATE INDEX IF NOT EXISTS keyword_plan_items_plan_idx ON keyword_plan_items (plan_id, position);
CREATE INDEX IF NOT EXISTS keyword_plan_items_generation_idx ON keyword_plan_items (generation_id) WHERE generation_id IS NOT NULL;
ALTER TABLE keyword_plan_items ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS keyword_serp_cache (
  cache_key          TEXT          PRIMARY KEY,
  keyword            TEXT          NOT NULL,
  location           TEXT          NOT NULL,
  device             TEXT          NOT NULL,
  signal             JSONB         NOT NULL,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS keyword_serp_cache_created_idx ON keyword_serp_cache (created_at);
ALTER TABLE keyword_serp_cache ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS schema_migrations (
  id          TEXT        PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
INSERT INTO schema_migrations (id) VALUES ('031-keyword-plans') ON CONFLICT (id) DO NOTHING;
`;

/** Reverses 031. Every saved plan and the shared page-one cache are lost. */
export const DOWN_SQL = `
DROP TABLE IF EXISTS keyword_plan_items;
DROP TABLE IF EXISTS keyword_plans;
DROP TABLE IF EXISTS keyword_serp_cache;
DELETE FROM schema_migrations WHERE id = '031-keyword-plans';
`;

export async function up(): Promise<void> {
  await sql.unsafe(MIGRATION_SQL);
}

const invokedDirectly = process.argv[1] && process.argv[1].includes('031-keyword-plans');
if (invokedDirectly) {
  up()
    .then(async () => {
      console.log('✅ Migration 031 applied: keyword_plans, keyword_plan_items, keyword_serp_cache created (or already existed).');
      await sql.end();
    })
    .catch(async (err) => {
      console.error('❌ Migration 031 failed:', err);
      try { await sql.end(); } catch (_) { /* ignore */ }
      process.exit(1);
    });
}
