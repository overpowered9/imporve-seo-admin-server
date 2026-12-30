/**
 * Saved keyword plans (migration 031): the plan, its pages, and what became of each page.
 *
 * Every plan is kept on the user's account: what they paid for stays available in the plugin and
 * the CMS. Each page records the article written for it (user_generations) and, once published, the
 * rank target (025) that watches it at the business's location.
 *
 * Postgres in production; an in-memory store for tests and for a server whose migration is not
 * applied yet (said once in the log).
 */
import sql from '../data/db.js';
import type { PlanPage } from '../services/keyword-data/keyword-plan.js';

export type PlanStatus = 'running' | 'ready' | 'failed';
export type ItemStatus = 'suggested' | 'generated' | 'published' | 'dismissed';

export interface PlanRow {
  id: number;
  created_at: string;
  finished_at: string | null;
  user_id: number;
  website_id: number;
  seed: string;
  country_iso: string;
  service_area: unknown;
  area_label: string | null;
  business: unknown;
  status: PlanStatus;
  stage: string | null;
  error: string | null;
  credits_charged: number;
  credits_refunded: boolean;
  dataforseo_cost_usd: number | null;
  ai_cost_usd: number | null;
  rank_location_code: number | null;
  stats: unknown;
}

export interface PlanItemRow extends Omit<PlanPage, 'chance' | 'score_parts' | 'checked'> {
  id: number;
  plan_id: number;
  position: number;
  chance: number | null;
  score_parts: PlanPage['score_parts'] | null;
  checked: boolean;
  refresh: boolean;
  status: ItemStatus;
  generation_id: number | null;
  generated_at: string | null;
  published_url: string | null;
  published_at: string | null;
  rank_target_id: number | null;
}

export interface NewPlan {
  user_id: number;
  website_id: number;
  seed: string;
  country_iso: string;
  service_area: unknown;
  area_label: string | null;
  business: unknown;
  credits_charged: number;
  rank_location_code: number | null;
}

export interface PlanStore {
  create(p: NewPlan): Promise<number>;
  setStage(id: number, stage: string): Promise<void>;
  /** Replaces the plan's pages (a later stage of the same run holds more of them). */
  saveItems(id: number, pages: PlanPage[]): Promise<void>;
  finish(id: number, f: { status: 'ready' | 'failed'; error?: string | null; dataforseo_cost_usd?: number | null; ai_cost_usd?: number | null; stats?: unknown }): Promise<void>;
  markRefunded(id: number): Promise<void>;
  /** A plan of this website, with its pages. */
  get(id: number, scope: { website_id?: number; user_id?: number }): Promise<{ plan: PlanRow; items: PlanItemRow[] } | null>;
  list(scope: { website_id?: number; user_id?: number }, limit?: number): Promise<Array<PlanRow & { items: number; generated: number; published: number }>>;
  setItemStatus(itemId: number, scope: { website_id: number }, status: 'suggested' | 'dismissed'): Promise<boolean>;
  /** The article written for a page (only the page's owner can link it). */
  linkGeneration(itemId: number, userId: number, generationId: number | null): Promise<boolean>;
  markPublished(itemId: number, scope: { website_id: number }, url: string, rankTargetId: number | null): Promise<PlanItemRow | null>;
  /** Running plans older than this (a restart killed them). */
  stale(olderThanMs: number): Promise<PlanRow[]>;
  /** One page of a plan this user owns (the article chain reads its searches); null when not theirs. */
  itemForUser(itemId: number, userId: number): Promise<PlanItemRow | null>;
  /** The page an article was written for (the plugin knows the article, not the page). */
  itemByGeneration(generationId: number, scope: { website_id: number }): Promise<number | null>;
  /** The whole search behind the plan (migration 032): every keyword, ranked, and what was left out. */
  saveSearch(id: number, search: unknown): Promise<void>;
  getSearch(id: number): Promise<unknown | null>;
  /**
   * Delete a finished plan of this website (migration 033: hidden, kept for the records). Answers
   * the rank-tracking targets no other saved plan still uses, or null when it is not this site's,
   * is still running, or deleting is not available yet (DeleteUnavailableError).
   */
  remove(id: number, scope: { website_id: number }): Promise<{ release: number[] } | null>;
}

/** Migration 033 not run: plans cannot be deleted yet. */
export class DeleteUnavailableError extends Error {
  constructor() {
    super('Deleting plans is not available yet (apply migration 033).');
  }
}

/**
 * A JSONB value as stored. postgres.js sends a JSON.stringify'd parameter cast straight to jsonb
 * as a JSON *string*, so the first plans (22 Dec 2026) hold every JSON field as text: parse those.
 * Writes now go through ::text::jsonb (as keyword-data-cache does), which stores real JSON.
 */
function json<T>(v: unknown, fallback: T): T {
  if (v === null || v === undefined) return fallback;
  if (typeof v !== 'string') return v as T;
  try {
    return (JSON.parse(v) as T) ?? fallback;
  } catch {
    return fallback;
  }
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function itemFromRow(r: Record<string, unknown>): PlanItemRow {
  return {
    id: Number(r.id),
    plan_id: Number(r.plan_id),
    position: Number(r.position),
    page_type: r.page_type as PlanItemRow['page_type'],
    main_keyword: String(r.main_keyword),
    supporting: json<string[]>(r.supporting, []),
    demand_label: r.demand_label as PlanItemRow['demand_label'],
    demand: Number(r.demand ?? 0),
    demand_measured: !!json<{ measured?: boolean } | null>(r.score_parts, null)?.measured,
    score: Number(r.score ?? 0),
    score_parts: json<PlanItemRow['score_parts']>(r.score_parts, null),
    chance: num(r.chance),
    outline: json<string[]>(r.outline, []),
    local_details: json<string[]>(r.local_details, []),
    map_firms: json<PlanItemRow['map_firms']>(r.map_firms, []),
    ai_summary: !!r.ai_summary,
    checked: !!r.checked,
    refresh: !!r.refresh,
    status: r.status as ItemStatus,
    generation_id: num(r.generation_id),
    generated_at: r.generated_at ? String(r.generated_at) : null,
    published_url: (r.published_url as string | null) ?? null,
    published_at: r.published_at ? String(r.published_at) : null,
    rank_target_id: num(r.rank_target_id),
  };
}

function planFromRow(r: Record<string, unknown>): PlanRow {
  return {
    id: Number(r.id),
    created_at: String(r.created_at),
    finished_at: r.finished_at ? String(r.finished_at) : null,
    user_id: Number(r.user_id),
    website_id: Number(r.website_id),
    seed: String(r.seed),
    country_iso: String(r.country_iso),
    service_area: json<unknown>(r.service_area, null),
    area_label: (r.area_label as string | null) ?? null,
    business: json<unknown>(r.business, null),
    status: r.status as PlanStatus,
    stage: (r.stage as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    credits_charged: Number(r.credits_charged ?? 0),
    credits_refunded: !!r.credits_refunded,
    dataforseo_cost_usd: num(r.dataforseo_cost_usd),
    ai_cost_usd: num(r.ai_cost_usd),
    rank_location_code: num(r.rank_location_code),
    stats: json<PlanRow['stats']>(r.stats, null),
  };
}

// ---------- memory ----------

/** Full keyword lists kept when they live in memory (no database, or migration 032 not run). */
export const MEMORY_SEARCHES = 30;

export function createMemoryPlanStore(now: () => Date = () => new Date()): PlanStore {
  const plans = new Map<number, PlanRow>();
  const items = new Map<number, PlanItemRow[]>();
  const searches = new Map<number, unknown>();
  let nextPlan = 1;
  let nextItem = 1;
  const inScope = (p: PlanRow, s: { website_id?: number; user_id?: number }) =>
    (s.website_id === undefined || p.website_id === s.website_id) && (s.user_id === undefined || p.user_id === s.user_id);
  const findItem = (itemId: number) => {
    for (const [pid, list] of items) {
      const it = list.find((i) => i.id === itemId);
      if (it) return { plan: plans.get(pid)!, item: it };
    }
    return null;
  };
  const deleted = new Set<number>();
  return {
    async create(p) {
      const id = nextPlan++;
      plans.set(id, {
        id, created_at: now().toISOString(), finished_at: null, ...p, status: 'running', stage: 'finding', error: null,
        credits_refunded: false, dataforseo_cost_usd: null, ai_cost_usd: null, stats: null,
      });
      items.set(id, []);
      return id;
    },
    async setStage(id, stage) {
      const p = plans.get(id);
      if (p) p.stage = stage;
    },
    async saveItems(id, pages) {
      const old = items.get(id) ?? [];
      const fresh = pages.map((pg, i) => {
        // A page kept from an earlier stage keeps its id and status.
        const prev = old.find((o) => o.main_keyword === pg.main_keyword);
        return {
          ...pg, id: prev?.id ?? nextItem++, plan_id: id, position: i + 1, refresh: false,
          status: prev?.status ?? 'suggested', generation_id: prev?.generation_id ?? null, generated_at: prev?.generated_at ?? null,
          published_url: prev?.published_url ?? null, published_at: prev?.published_at ?? null, rank_target_id: prev?.rank_target_id ?? null,
        };
      });
      // A page the user already used stays, after the new ones (as in Postgres).
      const used = old.filter((o) => !pages.some((p) => p.main_keyword === o.main_keyword) && (o.status !== 'suggested' || o.generation_id !== null));
      items.set(id, [...fresh, ...used.map((u, i) => ({ ...u, position: fresh.length + i + 1 }))]);
    },
    async finish(id, f) {
      const p = plans.get(id);
      if (!p) return;
      Object.assign(p, { status: f.status, error: f.error ?? null, finished_at: now().toISOString(), stage: f.status === 'ready' ? 'done' : p.stage });
      if (f.dataforseo_cost_usd !== undefined) p.dataforseo_cost_usd = f.dataforseo_cost_usd;
      if (f.ai_cost_usd !== undefined) p.ai_cost_usd = f.ai_cost_usd;
      if (f.stats !== undefined) p.stats = f.stats;
    },
    async markRefunded(id) {
      const p = plans.get(id);
      if (p) p.credits_refunded = true;
    },
    async get(id, scope) {
      const p = plans.get(id);
      if (!p || !inScope(p, scope) || deleted.has(id)) return null;
      return { plan: { ...p }, items: (items.get(id) ?? []).map((i) => ({ ...i })) };
    },
    async list(scope, limit = 20) {
      return [...plans.values()]
        .filter((p) => inScope(p, scope) && !deleted.has(p.id))
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
        .map((p) => {
          const its = items.get(p.id) ?? [];
          return { ...p, items: its.length, generated: its.filter((i) => i.generation_id !== null).length, published: its.filter((i) => i.status === 'published').length };
        });
    },
    async setItemStatus(itemId, scope, status) {
      const f = findItem(itemId);
      if (!f || f.plan.website_id !== scope.website_id) return false;
      f.item.status = status;
      return true;
    },
    async itemForUser(itemId, userId) {
      const f = findItem(itemId);
      return f && f.plan.user_id === userId ? { ...f.item } : null;
    },
    async linkGeneration(itemId, userId, generationId) {
      const f = findItem(itemId);
      if (!f || f.plan.user_id !== userId) return false;
      f.item.generation_id = generationId;
      f.item.generated_at = now().toISOString();
      if (f.item.status === 'suggested') f.item.status = 'generated';
      return true;
    },
    async markPublished(itemId, scope, url, rankTargetId) {
      const f = findItem(itemId);
      if (!f || f.plan.website_id !== scope.website_id) return null;
      Object.assign(f.item, { status: 'published', published_url: url, published_at: now().toISOString(), rank_target_id: rankTargetId });
      return { ...f.item };
    },
    async itemByGeneration(generationId, scope) {
      for (const [pid, list] of items) {
        if (plans.get(pid)?.website_id !== scope.website_id) continue;
        const it = list.find((i) => i.generation_id === generationId);
        if (it) return it.id;
      }
      return null;
    },
    async stale(olderThanMs) {
      const cut = now().getTime() - olderThanMs;
      return [...plans.values()].filter((p) => p.status === 'running' && new Date(p.created_at).getTime() < cut);
    },
    async saveSearch(id, search) {
      // A list is up to ~1 MB: memory keeps the most recent ones only.
      searches.delete(id);
      searches.set(id, search);
      while (searches.size > MEMORY_SEARCHES) searches.delete(searches.keys().next().value as number);
    },
    async getSearch(id) {
      return searches.get(id) ?? null;
    },
    async remove(id, scope) {
      const p = plans.get(id);
      if (!p || p.website_id !== scope.website_id || deleted.has(id) || p.status === 'running') return null;
      deleted.add(id);
      const targets = new Set((items.get(id) ?? []).map((i) => i.rank_target_id).filter((t): t is number => t !== null));
      for (const [pid, list] of items) {
        if (deleted.has(pid)) continue;
        for (const i of list) if (i.rank_target_id !== null) targets.delete(i.rank_target_id);
      }
      return { release: [...targets] };
    },
  };
}

// ---------- Postgres ----------

export function createPostgresPlanStore(db: typeof sql = sql): PlanStore {
  // Migration 033: deleted plans are hidden once the column exists; before that nothing is deleted.
  let hasDeleted: Promise<boolean> | null = null;
  const deletedColumn = () => {
    if (!hasDeleted) {
      hasDeleted = db`SELECT 1 FROM information_schema.columns WHERE table_name = 'keyword_plans' AND column_name = 'deleted_at' LIMIT 1`
        // Only "yes" is kept: until migration 033 runs, each call asks again.
        .then((r) => { if (!r.length) hasDeleted = null; return r.length > 0; })
        .catch(() => { hasDeleted = null; return false; });
    }
    return hasDeleted;
  };
  return {
    async create(p) {
      const rows = await db`
        INSERT INTO keyword_plans (user_id, website_id, seed, country_iso, service_area, area_label, business, status, stage, credits_charged, rank_location_code)
        VALUES (${p.user_id}, ${p.website_id}, ${p.seed}, ${p.country_iso}, ${JSON.stringify(p.service_area)}::text::jsonb, ${p.area_label},
                ${p.business === null || p.business === undefined ? null : JSON.stringify(p.business)}::text::jsonb, 'running', 'finding', ${p.credits_charged}, ${p.rank_location_code})
        RETURNING id`;
      return Number(rows[0].id);
    },
    async setStage(id, stage) {
      await db`UPDATE keyword_plans SET stage = ${stage} WHERE id = ${id}`;
    },
    async saveItems(id, pages) {
      await db.begin(async (tx) => {
        const old = await tx`SELECT id, main_keyword FROM keyword_plan_items WHERE plan_id = ${id}`;
        const keep = new Map(old.map((o) => [String(o.main_keyword), Number(o.id)]));
        // Positions move between stages: clear them first so the unique (plan, position) holds.
        await tx`UPDATE keyword_plan_items SET position = -id WHERE plan_id = ${id}`;
        const kept = new Set<number>();
        for (const [i, pg] of pages.entries()) {
          const parts = JSON.stringify({ ...pg.score_parts, measured: pg.demand_measured });
          const prev = keep.get(pg.main_keyword);
          if (prev) {
            kept.add(prev);
            await tx`
              UPDATE keyword_plan_items SET position = ${i + 1}, page_type = ${pg.page_type}, supporting = ${JSON.stringify(pg.supporting)}::text::jsonb,
                demand_label = ${pg.demand_label}, demand = ${pg.demand}, score = ${pg.score}, score_parts = ${parts}::text::jsonb, chance = ${pg.chance},
                outline = ${JSON.stringify(pg.outline)}::text::jsonb, local_details = ${JSON.stringify(pg.local_details)}::text::jsonb,
                map_firms = ${JSON.stringify(pg.map_firms)}::text::jsonb, ai_summary = ${pg.ai_summary}, checked = ${pg.checked}, updated_at = NOW()
              WHERE id = ${prev}`;
          } else {
            await tx`
              INSERT INTO keyword_plan_items (plan_id, position, page_type, main_keyword, supporting, demand_label, demand, score, score_parts, chance, outline, local_details, map_firms, ai_summary, checked)
              VALUES (${id}, ${i + 1}, ${pg.page_type}, ${pg.main_keyword}, ${JSON.stringify(pg.supporting)}::text::jsonb, ${pg.demand_label}, ${pg.demand}, ${pg.score},
                      ${parts}::text::jsonb, ${pg.chance}, ${JSON.stringify(pg.outline)}::text::jsonb, ${JSON.stringify(pg.local_details)}::text::jsonb,
                      ${JSON.stringify(pg.map_firms)}::text::jsonb, ${pg.ai_summary}, ${pg.checked})`;
          }
        }
        // A page an earlier stage showed but the final plan does not: gone, unless the user already used it.
        const drop = [...keep.values()].filter((v) => !kept.has(v));
        if (drop.length) await tx`DELETE FROM keyword_plan_items WHERE id = ANY(${drop}) AND status = 'suggested' AND generation_id IS NULL`;
        await tx`
          UPDATE keyword_plan_items SET position = (SELECT COALESCE(MAX(position), 0) FROM keyword_plan_items WHERE plan_id = ${id}) - position
          WHERE plan_id = ${id} AND position < 0`;
      });
    },
    async finish(id, f) {
      await db`
        UPDATE keyword_plans SET status = ${f.status}, error = ${f.error ?? null}, finished_at = NOW(),
          stage = CASE WHEN ${f.status} = 'ready' THEN 'done' ELSE stage END,
          dataforseo_cost_usd = COALESCE(${f.dataforseo_cost_usd ?? null}, dataforseo_cost_usd),
          ai_cost_usd = COALESCE(${f.ai_cost_usd ?? null}, ai_cost_usd),
          stats = COALESCE(${f.stats === undefined ? null : JSON.stringify(f.stats)}::text::jsonb, stats)
        WHERE id = ${id}`;
    },
    async markRefunded(id) {
      await db`UPDATE keyword_plans SET credits_refunded = TRUE WHERE id = ${id}`;
    },
    async get(id, scope) {
      const del = await deletedColumn();
      const rows = await db`
        SELECT id, created_at, finished_at, user_id, website_id, seed, country_iso, service_area, area_label, business, status, stage, error, credits_charged, credits_refunded, dataforseo_cost_usd, ai_cost_usd, search_id, rank_location_code, stats FROM keyword_plans WHERE id = ${id}
          AND (${scope.website_id ?? null}::int IS NULL OR website_id = ${scope.website_id ?? null})
          AND (${scope.user_id ?? null}::int IS NULL OR user_id = ${scope.user_id ?? null}) ${del ? db`AND deleted_at IS NULL` : db``}`;
      if (!rows.length) return null;
      const its = await db`SELECT * FROM keyword_plan_items WHERE plan_id = ${id} ORDER BY position`;
      return { plan: planFromRow(rows[0]), items: its.map((r) => itemFromRow(r)) };
    },
    async list(scope, limit = 20) {
      const del = await deletedColumn();
      const rows = await db`
        SELECT p.id, p.created_at, p.finished_at, p.user_id, p.website_id, p.seed, p.country_iso, p.service_area, p.area_label, p.business, p.status, p.stage, p.error, p.credits_charged, p.credits_refunded, p.dataforseo_cost_usd, p.ai_cost_usd, p.search_id, p.rank_location_code, p.stats,
          (SELECT COUNT(*) FROM keyword_plan_items i WHERE i.plan_id = p.id) AS items,
          (SELECT COUNT(*) FROM keyword_plan_items i WHERE i.plan_id = p.id AND i.generation_id IS NOT NULL) AS generated,
          (SELECT COUNT(*) FROM keyword_plan_items i WHERE i.plan_id = p.id AND i.status = 'published') AS published
        FROM keyword_plans p
        WHERE (${scope.website_id ?? null}::int IS NULL OR p.website_id = ${scope.website_id ?? null})
          AND (${scope.user_id ?? null}::int IS NULL OR p.user_id = ${scope.user_id ?? null}) ${del ? db`AND p.deleted_at IS NULL` : db``}
        ORDER BY p.created_at DESC LIMIT ${Math.min(100, Math.max(1, limit))}`;
      return rows.map((r) => ({ ...planFromRow(r), items: Number(r.items), generated: Number(r.generated), published: Number(r.published) }));
    },
    async setItemStatus(itemId, scope, status) {
      const rows = await db`
        UPDATE keyword_plan_items i SET status = ${status}, updated_at = NOW()
        FROM keyword_plans p WHERE i.id = ${itemId} AND p.id = i.plan_id AND p.website_id = ${scope.website_id} AND i.status <> 'published'
        RETURNING i.id`;
      return rows.length > 0;
    },
    async linkGeneration(itemId, userId, generationId) {
      const rows = await db`
        UPDATE keyword_plan_items i SET generation_id = ${generationId}, generated_at = NOW(), updated_at = NOW(),
          status = CASE WHEN i.status = 'suggested' THEN 'generated' ELSE i.status END
        FROM keyword_plans p WHERE i.id = ${itemId} AND p.id = i.plan_id AND p.user_id = ${userId}
        RETURNING i.id`;
      return rows.length > 0;
    },
    async markPublished(itemId, scope, url, rankTargetId) {
      const rows = await db`
        UPDATE keyword_plan_items i SET status = 'published', published_url = ${url}, published_at = NOW(), rank_target_id = ${rankTargetId}, updated_at = NOW()
        FROM keyword_plans p WHERE i.id = ${itemId} AND p.id = i.plan_id AND p.website_id = ${scope.website_id}
        RETURNING i.*`;
      return rows.length ? itemFromRow(rows[0]) : null;
    },
    async itemForUser(itemId, userId) {
      const rows = await db`
        SELECT i.* FROM keyword_plan_items i JOIN keyword_plans p ON p.id = i.plan_id
        WHERE i.id = ${itemId} AND p.user_id = ${userId} LIMIT 1`;
      return rows.length ? itemFromRow(rows[0]) : null;
    },
    async itemByGeneration(generationId, scope) {
      const rows = await db`
        SELECT i.id FROM keyword_plan_items i JOIN keyword_plans p ON p.id = i.plan_id
        WHERE i.generation_id = ${generationId} AND p.website_id = ${scope.website_id} ORDER BY i.id DESC LIMIT 1`;
      return rows.length ? Number(rows[0].id) : null;
    },
    async stale(olderThanMs) {
      const rows = await db`
        SELECT id, created_at, finished_at, user_id, website_id, seed, country_iso, service_area, area_label, business, status, stage, error, credits_charged, credits_refunded, dataforseo_cost_usd, ai_cost_usd, search_id, rank_location_code, stats FROM keyword_plans WHERE status = 'running' AND created_at < NOW() - make_interval(secs => ${Math.round(olderThanMs / 1000)})`;
      return rows.map((r) => planFromRow(r));
    },
    async saveSearch(id, search) {
      await db`UPDATE keyword_plans SET search = ${JSON.stringify(search)}::text::jsonb WHERE id = ${id}`;
    },
    async getSearch(id) {
      const rows = await db`SELECT search FROM keyword_plans WHERE id = ${id}`;
      return rows.length ? json<unknown>(rows[0].search, null) : null;
    },
    async remove(id, scope) {
      if (!(await deletedColumn())) throw new DeleteUnavailableError();
      const rows = await db`
        UPDATE keyword_plans SET deleted_at = NOW()
        WHERE id = ${id} AND website_id = ${scope.website_id} AND deleted_at IS NULL AND status <> 'running'
        RETURNING id`;
      if (!rows.length) return null;
      const free = await db`
        SELECT DISTINCT i.rank_target_id AS t FROM keyword_plan_items i
        WHERE i.plan_id = ${id} AND i.rank_target_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM keyword_plan_items j JOIN keyword_plans q ON q.id = j.plan_id
            WHERE j.rank_target_id = i.rank_target_id AND q.deleted_at IS NULL)`;
      return { release: free.map((r) => Number(r.t)) };
    },
  };
}

/** Postgres, switching to memory once (and saying so) when the tables are missing. */
export function createFallbackPlanStore(log: (l: string) => void = (l) => console.warn(l)): PlanStore {
  const pg = createPostgresPlanStore();
  const memory = createMemoryPlanStore();
  let useMemory = false;
  const wrap = <K extends keyof PlanStore>(k: K): PlanStore[K] =>
    (async (...args: unknown[]) => {
      if (useMemory) return (memory[k] as (...a: unknown[]) => unknown)(...args);
      try {
        return await (pg[k] as (...a: unknown[]) => unknown)(...args);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/relation "keyword_plan/i.test(msg)) {
          log(`[keyword-plans] tables missing, keeping plans in memory (apply migration 031): ${msg.slice(0, 160)}`);
          useMemory = true;
          return (memory[k] as (...a: unknown[]) => unknown)(...args);
        }
        throw err;
      }
    }) as PlanStore[K];
  // Migration 032 not run yet: the lists stay in memory (lost on restart), said once.
  let searchInMemory = false;
  const missingColumn = (err: unknown) => /column "search"/i.test(err instanceof Error ? err.message : String(err));
  const saveSearch: PlanStore['saveSearch'] = async (id, search) => {
    if (useMemory || searchInMemory) return memory.saveSearch(id, search);
    try {
      await pg.saveSearch(id, search);
    } catch (err) {
      if (!missingColumn(err)) throw err;
      log('[keyword-plans] keyword_plans.search missing, keeping plan keyword lists in memory (apply migration 032)');
      searchInMemory = true;
      await memory.saveSearch(id, search);
    }
  };
  const getSearch: PlanStore['getSearch'] = async (id) => {
    if (useMemory || searchInMemory) return memory.getSearch(id);
    try {
      return await pg.getSearch(id);
    } catch (err) {
      if (!missingColumn(err)) throw err;
      searchInMemory = true;
      return memory.getSearch(id);
    }
  };
  return {
    saveSearch, getSearch,
    create: wrap('create'), setStage: wrap('setStage'), saveItems: wrap('saveItems'), finish: wrap('finish'), markRefunded: wrap('markRefunded'),
    get: wrap('get'), list: wrap('list'), setItemStatus: wrap('setItemStatus'), linkGeneration: wrap('linkGeneration'),
    markPublished: wrap('markPublished'), stale: wrap('stale'), itemByGeneration: wrap('itemByGeneration'), itemForUser: wrap('itemForUser'),
    remove: wrap('remove'),
  };
}

let live: PlanStore | null = null;
export function livePlanStore(): PlanStore {
  if (!live) live = createFallbackPlanStore();
  return live;
}
