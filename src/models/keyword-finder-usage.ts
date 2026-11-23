/**
 * D13: Keyword Finder searches per site per UTC day (table keyword_finder_site_usage, migration 028).
 *
 * A reservation, not a count (same reasoning as keyword-usage.ts): the slot is taken up front by a
 * single conditional upsert that only increments while `used < limit`, and a search that fails or
 * finds nothing gives it back.
 *
 * KEYWORD_FINDER_USAGE=memory keeps the counter in this process only (local development: the local
 * .env points at the production database). If the table is missing, the store switches to memory
 * once and says so in the log: the cap still holds per process instead of disappearing.
 */
import sql from '../data/db.js';

export interface FinderUsageReservation {
  /** Searches used today, including this one. */
  used: number;
  /** The UTC day the slot was taken from (YYYY-MM-DD), released against this exact day. */
  usageDate: string;
}

export interface FinderUsageStore {
  reserve(websiteId: number, limit: number): Promise<FinderUsageReservation | null>;
  release(websiteId: number, usageDate: string): Promise<void>;
}

export const FINDER_SITE_DAILY_LIMIT_DEFAULT = 5;

/** KEYWORD_FINDER_SITE_DAILY_LIMIT: a clean positive integer, else the default. */
export function finderSiteDailyLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.KEYWORD_FINDER_SITE_DAILY_LIMIT ?? '').trim();
  if (!/^\d+$/.test(raw)) return FINDER_SITE_DAILY_LIMIT_DEFAULT;
  const n = parseInt(raw, 10);
  return n > 0 ? n : FINDER_SITE_DAILY_LIMIT_DEFAULT;
}

function utcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function createMemoryFinderUsage(now: () => Date = () => new Date()): FinderUsageStore {
  const used = new Map<string, number>();
  return {
    async reserve(websiteId, limit) {
      if (!(limit > 0)) return null;
      const day = utcDay(now());
      const key = `${websiteId}:${day}`;
      const n = used.get(key) ?? 0;
      if (n >= limit) return null;
      used.set(key, n + 1);
      return { used: n + 1, usageDate: day };
    },
    async release(websiteId, usageDate) {
      const key = `${websiteId}:${usageDate}`;
      const n = used.get(key) ?? 0;
      if (n > 0) used.set(key, n - 1);
    },
  };
}

export function createPostgresFinderUsage(db: typeof sql = sql, log: (l: string) => void = (l) => console.warn(l)): FinderUsageStore {
  const memory = createMemoryFinderUsage();
  let useMemory = false;
  const fallback = (err: unknown) => {
    if (!useMemory) log(`[keyword-finder-usage] table unavailable, counting in memory (apply migration 028): ${err instanceof Error ? err.message.slice(0, 160) : String(err)}`);
    useMemory = true;
  };
  return {
    async reserve(websiteId, limit) {
      if (useMemory) return memory.reserve(websiteId, limit);
      if (!(limit > 0)) return null;
      try {
        const rows = await db<Array<{ used: number; usage_date: string }>>`
          INSERT INTO keyword_finder_site_usage (website_id, usage_date, used)
          VALUES (${websiteId}, (NOW() AT TIME ZONE 'UTC')::date, 1)
          ON CONFLICT (website_id, usage_date) DO UPDATE
            SET used = keyword_finder_site_usage.used + 1, updated_at = NOW()
            WHERE keyword_finder_site_usage.used < ${limit}
          RETURNING used, usage_date::text AS usage_date`;
        const row = rows[0];
        return row ? { used: Number(row.used), usageDate: String(row.usage_date) } : null;
      } catch (err) {
        fallback(err);
        return memory.reserve(websiteId, limit);
      }
    },
    async release(websiteId, usageDate) {
      if (useMemory) return memory.release(websiteId, usageDate);
      try {
        await db`
          UPDATE keyword_finder_site_usage
          SET used = GREATEST(used - 1, 0), updated_at = NOW()
          WHERE website_id = ${websiteId} AND usage_date = ${usageDate}::date`;
      } catch (err) {
        fallback(err);
      }
    },
  };
}

let singleton: FinderUsageStore | null = null;
export function liveFinderUsage(env: NodeJS.ProcessEnv = process.env): FinderUsageStore {
  if (singleton) return singleton;
  singleton = (env.KEYWORD_FINDER_USAGE || '').trim().toLowerCase() === 'memory' ? createMemoryFinderUsage() : createPostgresFinderUsage();
  return singleton;
}
