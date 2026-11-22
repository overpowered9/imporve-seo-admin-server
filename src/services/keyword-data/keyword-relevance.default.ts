/**
 * Live wiring for the Keyword Finder relevance check (keyword-relevance.ts): the low-cost model
 * (ANTHROPIC_MODEL), the editable prompt from the registry (keyword_finder_relevance; the in-code
 * text when not seeded), and the cache.
 *
 * Cache: Postgres table keyword_relevance_cache (migration 027). KEYWORD_RELEVANCE_CACHE=memory keeps
 * it in this process only (local development: the local .env points at the production database).
 * If the table is missing, the cache switches to memory once and says so in the log.
 */
import sql from '../../data/db.js';
import { config } from '../../config/config.js';
import { anthropicProviderCall } from '../model-call.js';
import { PromptManagementService } from '../prompt-management.service.js';
import { checkRelevance, createMemoryRelevanceCache, RELEVANCE_PROMPT_DEF, type BusinessContext, type RelevanceCache, type RelevanceRun } from './keyword-relevance.js';

const TTL_DAYS = 90;

export function createPostgresRelevanceCache(db: typeof sql = sql, log: (l: string) => void = (l) => console.warn(l)): RelevanceCache {
  const memory = createMemoryRelevanceCache();
  let useMemory = false;
  const fallback = (err: unknown) => {
    if (!useMemory) log(`[keyword-relevance] cache table unavailable, using memory (apply migration 027): ${err instanceof Error ? err.message.slice(0, 160) : String(err)}`);
    useMemory = true;
  };
  return {
    async get(keys) {
      if (useMemory || !keys.length) return memory.get(keys);
      try {
        const rows = await db<Array<{ cache_key: string; customer_search: boolean; reason: string }>>`
          SELECT cache_key, customer_search, reason FROM keyword_relevance_cache
          WHERE cache_key = ANY(${keys}) AND created_at > NOW() - make_interval(days => ${TTL_DAYS})`;
        return new Map(rows.map((r) => [r.cache_key, { customer_search: r.customer_search, reason: r.reason }]));
      } catch (err) {
        fallback(err);
        return memory.get(keys);
      }
    },
    async set(entries) {
      await memory.set(entries);
      if (useMemory) return;
      try {
        for (const e of entries) {
          await db`
            INSERT INTO keyword_relevance_cache (cache_key, niche, business_type, keyword, prompt_version, customer_search, reason)
            VALUES (${e.key}, ${e.niche}, ${e.business_type}, ${e.keyword}, ${e.prompt_version}, ${e.customer_search}, ${e.reason})
            ON CONFLICT (cache_key) DO UPDATE SET customer_search = EXCLUDED.customer_search, reason = EXCLUDED.reason, created_at = NOW()`;
        }
      } catch (err) {
        fallback(err);
      }
    },
  };
}

let cacheSingleton: RelevanceCache | null = null;
export function liveRelevanceCache(env: NodeJS.ProcessEnv = process.env): RelevanceCache {
  if (cacheSingleton) return cacheSingleton;
  cacheSingleton = (env.KEYWORD_RELEVANCE_CACHE || '').trim().toLowerCase() === 'memory' ? createMemoryRelevanceCache() : createPostgresRelevanceCache();
  return cacheSingleton;
}

export async function liveRelevancePrompt(svc: PromptManagementService = new PromptManagementService()): Promise<{ text: string; source: 'db' | 'fallback'; dbVersion?: number | null }> {
  try {
    const v = await svc.getPromptWithVersion(RELEVANCE_PROMPT_DEF.templateType);
    if (v.text && v.text.includes('"customer_search"')) return { text: v.text, source: 'db', dbVersion: v.version };
  } catch {
    // Not seeded yet, or Mongo unavailable: the in-code text.
  }
  return { text: RELEVANCE_PROMPT_DEF.fallback, source: 'fallback' };
}

export function liveRelevanceCheck(): (keywords: string[], ctx: BusinessContext) => Promise<RelevanceRun> {
  return (keywords, ctx) =>
    checkRelevance(keywords, ctx, {
      model: config.anthropicModel,
      call: anthropicProviderCall,
      resolvePrompt: () => liveRelevancePrompt(),
      cache: liveRelevanceCache(),
    });
}

/** Tests only. */
export function __resetRelevanceCache(): void {
  cacheSingleton = null;
}
