/**
 * Page-one checks shared between plans and users (keyword plan, step 5): one keyword, one place,
 * one device, kept 7 days. Two roofers in Tampa asking about "roof repair cost" pay for one check.
 *
 * Postgres table keyword_serp_cache (migration 031); memory when the table is missing (said once).
 */
import sql from '../../data/db.js';
import { normalizeKeyword } from './keyword-data.types.js';
import type { SerpSignal } from './serp-signal.service.js';

export const SERP_CACHE_TTL_DAYS = 7;

export interface SerpCache {
  get(key: string): Promise<SerpSignal | null>;
  set(key: string, parts: { keyword: string; location: string; device: string }, signal: SerpSignal): Promise<void>;
}

export function serpCacheKey(keyword: string, location: string, device: string): string {
  return `${normalizeKeyword(keyword)}|${location}|${device}`;
}

export function createMemorySerpCache(now: () => number = () => Date.now()): SerpCache {
  const m = new Map<string, { at: number; signal: SerpSignal }>();
  return {
    async get(key) {
      const hit = m.get(key);
      return hit && now() - hit.at < SERP_CACHE_TTL_DAYS * 86_400_000 ? hit.signal : null;
    },
    async set(key, _parts, signal) {
      m.set(key, { at: now(), signal });
    },
  };
}

export function createPostgresSerpCache(db: typeof sql = sql, log: (l: string) => void = (l) => console.warn(l)): SerpCache {
  const memory = createMemorySerpCache();
  let useMemory = false;
  const fallback = (err: unknown) => {
    if (!useMemory) log(`[keyword-serp-cache] table unavailable, using memory (apply migration 031): ${err instanceof Error ? err.message.slice(0, 160) : String(err)}`);
    useMemory = true;
  };
  return {
    async get(key) {
      if (useMemory) return memory.get(key);
      try {
        const rows = await db`
          SELECT signal FROM keyword_serp_cache
          WHERE cache_key = ${key} AND created_at > NOW() - make_interval(days => ${SERP_CACHE_TTL_DAYS})`;
        if (!rows.length) return null;
        // Rows written before 22 Dec 2026 hold the signal as a JSON string (postgres.js + ::jsonb).
        const raw = rows[0].signal;
        if (typeof raw !== 'string') return raw as SerpSignal;
        try {
          const parsed = JSON.parse(raw) as unknown;
          return parsed && typeof parsed === 'object' ? (parsed as SerpSignal) : null;
        } catch {
          return null;
        }
      } catch (err) {
        fallback(err);
        return memory.get(key);
      }
    },
    async set(key, parts, signal) {
      await memory.set(key, parts, signal);
      if (useMemory) return;
      try {
        await db`
          INSERT INTO keyword_serp_cache (cache_key, keyword, location, device, signal)
          VALUES (${key}, ${parts.keyword}, ${parts.location}, ${parts.device}, ${JSON.stringify(signal)}::text::jsonb)
          ON CONFLICT (cache_key) DO UPDATE SET signal = EXCLUDED.signal, created_at = NOW()`;
      } catch (err) {
        fallback(err);
      }
    },
  };
}

let live: SerpCache | null = null;
export function liveSerpCache(): SerpCache {
  if (!live) live = createPostgresSerpCache();
  return live;
}

export interface CachedCheckDeps {
  serp: { check: (p: { keyword: string; location_code: number; language_code?: string; location_coordinate?: string; device?: 'desktop' | 'mobile' }) => Promise<{ signal: SerpSignal; cost_usd: number }> };
  cache: SerpCache;
  log?: (l: string) => void;
}

/**
 * The page-one check as a phone sees it, from the business city's coordinates when known (the map
 * pack depends on where the phone is), else from the location code. A check by coordinates that
 * fails is asked again by location code. `spent` adds up what the calls cost (cache hits are free).
 */
export function createCachedCheck(
  deps: CachedCheckDeps,
  where: { location_code: number; location_coordinate?: string | null; language_code?: string },
): { check: (keyword: string) => Promise<SerpSignal>; spent: () => number; hits: () => number } {
  const log = deps.log ?? ((l: string) => console.log(l));
  const device = 'mobile' as const;
  let spent = 0;
  let hits = 0;
  const location = where.location_coordinate ? `geo:${where.location_coordinate}` : `loc:${where.location_code}`;
  return {
    spent: () => Number(spent.toFixed(6)),
    hits: () => hits,
    async check(keyword) {
      const key = serpCacheKey(keyword, location, device);
      const cached = await deps.cache.get(key).catch(() => null);
      if (cached) {
        hits += 1;
        return cached;
      }
      let r: { signal: SerpSignal; cost_usd: number };
      try {
        r = await deps.serp.check({ keyword, location_code: where.location_code, language_code: where.language_code, location_coordinate: where.location_coordinate ?? undefined, device });
      } catch (err) {
        if (!where.location_coordinate) throw err;
        log(`[keyword-plan] check by coordinates failed for "${keyword}", asking by location: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
        r = await deps.serp.check({ keyword, location_code: where.location_code, language_code: where.language_code, device });
      }
      spent += r.cost_usd;
      await deps.cache.set(key, { keyword, location, device }, r.signal).catch(() => {});
      return r.signal;
    },
  };
}
