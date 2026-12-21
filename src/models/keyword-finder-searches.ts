/**
 * Keyword Finder search log (table keyword_finder_searches, migration 030).
 *
 * One record per search, admin panel or plugin site: what was asked, what it cost (DataForSEO by
 * step, plus the relevance check's model cost) and what it recommended, kept compact. It exists to
 * price searches from data, to replay real searches when the pipeline changes, and to check later
 * whether recommended keywords ranked.
 *
 * NEVER IN THE USER'S WAY. Recording is fire-and-forget from the routes: a write that fails is
 * logged and dropped, and the search has already been answered. If the table is missing (code
 * deployed before the migration), the log switches to this process's memory once, says so, and
 * keeps the most recent searches there, so the admin view still works until the migration is run.
 *
 * Only a MISSING TABLE switches to memory. Any other failure (a dropped connection, a timeout) is
 * thrown to the caller and the next search tries the database again: switching for good on a blip
 * would silently stop the history being kept until the next restart, which is the one thing this
 * log is for. (The usage store, 028, switches on any error; for a daily cap that is the safer way
 * to fail, for a history it is not.)
 *
 * KEYWORD_FINDER_SEARCH_LOG=memory keeps the log in this process only (local development: the local
 * .env points at the production database), the same convention as KEYWORD_FINDER_USAGE.
 */
import sql from '../data/db.js';
import type { FinderCostBreakdown, FinderMode, FinderResult } from '../services/keyword-data/keyword-finder.service.js';

export type SearchSource = 'admin' | 'site';

export interface SearchBusiness {
  niche?: string;
  business_type?: string;
  services?: string;
  description?: string;
}

/** What the route knows about a search before the service runs. */
export interface SearchMeta {
  source: SearchSource;
  website_id: number | null;
  user_id: number | null;
  seed: string;
  country_iso: string;
  /** The town as the plugin user typed it ("Palo Alto, CA"); null for admin searches. */
  requested_town: string | null;
  requested_location_code: number | null;
  mode: FinderMode;
  list_limit: number | null;
  serp_check: 'off' | 'top';
  business: SearchBusiness | null;
  duration_ms: number;
}

/** The recommendations, compact: enough to check later whether they ranked. */
export interface SearchResults {
  items: Array<{
    k: string;
    light: string;
    vol: number | null;
    scope: string;
    kd: number | null;
    intent: string | null;
    score: number | null;
    long_tail: boolean;
    /** The first-page check's verdict on whether an article can win; null when not checked. */
    serp_ok: boolean | null;
    /** Nathan's estimate (searches a month across the service area) and where it came from. */
    est?: number | null;
    est_src?: string | null;
    /** Step 3: the same search worded another way, merged into this row. */
    var?: string[];
    /** Step 4: which list found it (labs, google_ideas, both). Absent when the ideas were not asked for. */
    src?: string;
  }>;
  near_me: string[];
  /** by: relevance (the AI check), other_place or firm_name (the free cleaning, step 3). Absent on older rows. */
  excluded: Array<{ k: string; customer_search: boolean | null; reason: string; by?: string }>;
}

export interface SearchRecord extends SearchMeta {
  status: 'ok' | 'error';
  error_code: string | null;
  level_used_code: number | null;
  level_used_name: string | null;
  volume_scope: 'local' | 'national' | null;
  returned: number | null;
  near_me: number | null;
  dropped: number | null;
  unchecked: number | null;
  no_data: number | null;
  serp_checked: number | null;
  /** DataForSEO, from the service result. Null for a failed search: the spend is in the logs. */
  dataforseo_cost_usd: number | null;
  /** The relevance check's model cost. Null when it was not known. */
  ai_cost_usd: number | null;
  cost_breakdown: FinderCostBreakdown | null;
  relevance_prompt: string | null;
  results: SearchResults | null;
}

export interface StoredSearch extends Omit<SearchRecord, 'results'> {
  id: number;
  created_at: string;
  results?: SearchResults | null;
}

export interface SearchSummary {
  days: number;
  searches: number;
  ok: number;
  errors: number;
  dataforseo_cost_usd: number;
  ai_cost_usd: number;
  /** Total cost over successful searches, per successful search. Null with none. */
  per_search_usd: number | null;
  by_source: Record<SearchSource, { searches: number; dataforseo_cost_usd: number; ai_cost_usd: number }>;
}

export interface RecentQuery {
  limit: number;
  source?: SearchSource;
  website_id?: number;
}

export interface FinderSearchLog {
  record(r: SearchRecord): Promise<void>;
  recent(q: RecentQuery): Promise<StoredSearch[]>;
  get(id: number): Promise<StoredSearch | null>;
  summary(days: number): Promise<SearchSummary>;
}

// ---------- building a record ----------

export function searchRecordFromResult(meta: SearchMeta, result: FinderResult): SearchRecord {
  return {
    ...meta,
    status: 'ok',
    error_code: null,
    level_used_code: result.level_used?.location_code ?? null,
    level_used_name: result.level_used?.location_name ?? null,
    volume_scope: result.level_used ? 'local' : 'national',
    returned: result.items.length,
    near_me: result.near_me.length,
    dropped: result.relevance.dropped,
    unchecked: result.relevance.unchecked,
    no_data: result.keywords_without_data,
    serp_checked: result.serp_checked,
    dataforseo_cost_usd: result.cost_usd,
    ai_cost_usd: result.relevance.cost_usd,
    cost_breakdown: result.cost_breakdown ?? null,
    relevance_prompt: result.relevance.prompt_version,
    results: {
      items: result.items.map((i) => ({
        k: i.keyword,
        light: i.light,
        vol: i.volume_used,
        scope: i.volume_scope,
        kd: i.keyword_difficulty,
        intent: i.intent,
        score: i.opportunity_score,
        long_tail: i.long_tail,
        serp_ok: i.serp ? i.serp.article_viable : null,
        // Nathan's estimate, kept for the pilot (estimated order vs Search Console). Absent when not asked for.
        ...(i.estimated_demand !== undefined ? { est: i.estimated_demand, est_src: i.demand_source ?? null } : {}),
        ...(i.variants?.length ? { var: i.variants } : {}),
        ...(i.found_by ? { src: i.found_by } : {}),
      })),
      near_me: result.near_me.map((i) => i.keyword),
      excluded: result.excluded.map((e) => ({ k: e.keyword, customer_search: e.relevance.customer_search, reason: e.relevance.reason, by: e.dropped_by })),
    },
  };
}

export function searchRecordFromError(meta: SearchMeta, errorCode: string): SearchRecord {
  return {
    ...meta,
    status: 'error',
    error_code: errorCode,
    level_used_code: null,
    level_used_name: null,
    volume_scope: null,
    returned: null,
    near_me: null,
    dropped: null,
    unchecked: null,
    no_data: null,
    serp_checked: null,
    dataforseo_cost_usd: null,
    ai_cost_usd: null,
    cost_breakdown: null,
    relevance_prompt: null,
    results: null,
  };
}

// ---------- summary over records (memory) ----------

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Totals for one (source, status) group: what the SQL GROUP BY returns, and what memory builds. */
export interface SearchGroup {
  source: SearchSource;
  status: 'ok' | 'error';
  searches: number;
  dataforseo_cost_usd: number;
  ai_cost_usd: number;
}

export function groupSearches(rows: Array<Pick<SearchRecord, 'source' | 'status' | 'dataforseo_cost_usd' | 'ai_cost_usd'>>): SearchGroup[] {
  const groups = new Map<string, SearchGroup>();
  for (const r of rows) {
    const key = `${r.source}:${r.status}`;
    const g = groups.get(key) ?? { source: r.source, status: r.status, searches: 0, dataforseo_cost_usd: 0, ai_cost_usd: 0 };
    g.searches += 1;
    g.dataforseo_cost_usd += r.dataforseo_cost_usd ?? 0;
    g.ai_cost_usd += r.ai_cost_usd ?? 0;
    groups.set(key, g);
  }
  return [...groups.values()];
}

export function summarize(groups: SearchGroup[], days: number): SearchSummary {
  const by_source: SearchSummary['by_source'] = {
    admin: { searches: 0, dataforseo_cost_usd: 0, ai_cost_usd: 0 },
    site: { searches: 0, dataforseo_cost_usd: 0, ai_cost_usd: 0 },
  };
  let searches = 0;
  let ok = 0;
  let dfs = 0;
  let ai = 0;
  for (const g of groups) {
    const s = by_source[g.source];
    if (!s) continue;
    s.searches += g.searches;
    s.dataforseo_cost_usd += g.dataforseo_cost_usd;
    s.ai_cost_usd += g.ai_cost_usd;
    searches += g.searches;
    dfs += g.dataforseo_cost_usd;
    ai += g.ai_cost_usd;
    if (g.status === 'ok') ok += g.searches;
  }
  for (const s of Object.values(by_source)) {
    s.dataforseo_cost_usd = round6(s.dataforseo_cost_usd);
    s.ai_cost_usd = round6(s.ai_cost_usd);
  }
  return {
    days,
    searches,
    ok,
    errors: searches - ok,
    dataforseo_cost_usd: round6(dfs),
    ai_cost_usd: round6(ai),
    per_search_usd: ok ? round6((dfs + ai) / ok) : null,
    by_source,
  };
}

// ---------- stores ----------

export const MEMORY_LOG_CAPACITY = 500;

export function createMemorySearchLog(now: () => Date = () => new Date(), capacity = MEMORY_LOG_CAPACITY): FinderSearchLog {
  const rows: StoredSearch[] = [];
  let nextId = 1;
  return {
    async record(r) {
      rows.unshift({ ...r, id: nextId++, created_at: now().toISOString() });
      if (rows.length > capacity) rows.length = capacity;
    },
    async recent(q) {
      return rows
        .filter((r) => (!q.source || r.source === q.source) && (q.website_id === undefined || r.website_id === q.website_id))
        .slice(0, q.limit)
        .map(({ results: _results, ...rest }) => rest);
    },
    async get(id) {
      return rows.find((r) => r.id === id) ?? null;
    },
    async summary(days) {
      const since = now().getTime() - days * 86_400_000;
      return summarize(groupSearches(rows.filter((r) => Date.parse(r.created_at) >= since)), days);
    },
  };
}

type SqlTag = (strings: TemplateStringsArray, ...values: any[]) => Promise<any[]>;

const jsonOrNull = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** A database row back into a StoredSearch (NUMERIC arrives as a string; BIGSERIAL too). */
function fromRow(row: Record<string, any>): StoredSearch {
  return {
    id: Number(row.id),
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    source: row.source,
    website_id: num(row.website_id),
    user_id: num(row.user_id),
    seed: row.seed,
    country_iso: row.country_iso,
    requested_town: row.requested_town ?? null,
    requested_location_code: num(row.requested_location_code),
    level_used_code: num(row.level_used_code),
    level_used_name: row.level_used_name ?? null,
    volume_scope: row.volume_scope ?? null,
    mode: row.mode,
    list_limit: num(row.list_limit),
    serp_check: row.serp_check,
    business: row.business ?? null,
    status: row.status,
    error_code: row.error_code ?? null,
    returned: num(row.returned),
    near_me: num(row.near_me),
    dropped: num(row.dropped),
    unchecked: num(row.unchecked),
    no_data: num(row.no_data),
    serp_checked: num(row.serp_checked),
    dataforseo_cost_usd: num(row.dataforseo_cost_usd),
    ai_cost_usd: num(row.ai_cost_usd),
    cost_breakdown: row.cost_breakdown ?? null,
    relevance_prompt: row.relevance_prompt ?? null,
    duration_ms: num(row.duration_ms) ?? 0,
    ...(row.results !== undefined ? { results: row.results ?? null } : {}),
  };
}

/** Postgres undefined_table: the migration has not been applied. */
export function isMissingTable(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === '42P01';
}

export function createPostgresSearchLog(db: SqlTag = sql as unknown as SqlTag, log: (l: string) => void = (l) => console.warn(l)): FinderSearchLog {
  const memory = createMemorySearchLog();
  let useMemory = false;
  /** Switches to memory if the table is missing; otherwise rethrows, and the next call retries the database. */
  const fallback = (err: unknown) => {
    if (!isMissingTable(err)) throw err;
    if (!useMemory) log(`[keyword-finder-searches] table missing, keeping recent searches in memory (apply migration 030): ${err instanceof Error ? err.message.slice(0, 160) : String(err)}`);
    useMemory = true;
  };
  return {
    async record(r) {
      if (useMemory) return memory.record(r);
      try {
        await db`
          INSERT INTO keyword_finder_searches (
            source, website_id, user_id, seed, country_iso, requested_town, requested_location_code,
            level_used_code, level_used_name, volume_scope, mode, list_limit, serp_check, business,
            status, error_code, returned, near_me, dropped, unchecked, no_data, serp_checked,
            dataforseo_cost_usd, ai_cost_usd, cost_breakdown, relevance_prompt, duration_ms, results
          ) VALUES (
            ${r.source}, ${r.website_id}, ${r.user_id}, ${r.seed}, ${r.country_iso}, ${r.requested_town}, ${r.requested_location_code},
            ${r.level_used_code}, ${r.level_used_name}, ${r.volume_scope}, ${r.mode}, ${r.list_limit}, ${r.serp_check}, ${jsonOrNull(r.business)}::text::jsonb,
            ${r.status}, ${r.error_code}, ${r.returned}, ${r.near_me}, ${r.dropped}, ${r.unchecked}, ${r.no_data}, ${r.serp_checked},
            ${r.dataforseo_cost_usd}, ${r.ai_cost_usd}, ${jsonOrNull(r.cost_breakdown)}::text::jsonb, ${r.relevance_prompt}, ${Math.round(r.duration_ms)}, ${jsonOrNull(r.results)}::text::jsonb
          )`;
      } catch (err) {
        fallback(err);
        await memory.record(r);
      }
    },
    async recent(q) {
      if (useMemory) return memory.recent(q);
      try {
        const source = q.source ?? null;
        const website = q.website_id ?? null;
        const rows = await db`
          SELECT id, created_at, source, website_id, user_id, seed, country_iso, requested_town, requested_location_code,
                 level_used_code, level_used_name, volume_scope, mode, list_limit, serp_check, business,
                 status, error_code, returned, near_me, dropped, unchecked, no_data, serp_checked,
                 dataforseo_cost_usd, ai_cost_usd, cost_breakdown, relevance_prompt, duration_ms
          FROM keyword_finder_searches
          WHERE (${source}::text IS NULL OR source = ${source})
            AND (${website}::int IS NULL OR website_id = ${website})
          ORDER BY created_at DESC
          LIMIT ${q.limit}`;
        return rows.map(fromRow);
      } catch (err) {
        fallback(err);
        return memory.recent(q);
      }
    },
    async get(id) {
      if (useMemory) return memory.get(id);
      try {
        const rows = await db`SELECT * FROM keyword_finder_searches WHERE id = ${id}`;
        return rows[0] ? fromRow(rows[0]) : null;
      } catch (err) {
        fallback(err);
        return memory.get(id);
      }
    },
    async summary(days) {
      if (useMemory) return memory.summary(days);
      try {
        const rows = await db`
          SELECT source, status,
                 COUNT(*)::int AS searches,
                 COALESCE(SUM(dataforseo_cost_usd), 0)::float8 AS dfs,
                 COALESCE(SUM(ai_cost_usd), 0)::float8 AS ai
          FROM keyword_finder_searches
          WHERE created_at >= NOW() - make_interval(days => ${days})
          GROUP BY source, status`;
        return summarize(
          rows.map((g) => ({ source: g.source, status: g.status, searches: Number(g.searches), dataforseo_cost_usd: Number(g.dfs), ai_cost_usd: Number(g.ai) })),
          days,
        );
      } catch (err) {
        fallback(err);
        return memory.summary(days);
      }
    },
  };
}

let singleton: FinderSearchLog | null = null;
export function liveFinderSearchLog(env: NodeJS.ProcessEnv = process.env): FinderSearchLog {
  if (singleton) return singleton;
  singleton = (env.KEYWORD_FINDER_SEARCH_LOG || '').trim().toLowerCase() === 'memory' ? createMemorySearchLog() : createPostgresSearchLog();
  return singleton;
}
