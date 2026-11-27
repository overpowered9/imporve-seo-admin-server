/**
 * Live wiring for the search data lookup: the shared DataForSEO client (same credentials as the
 * keyword data work, S11), the in-memory locations index, and the per-session cache (S9, W12).
 */
import { dataForSeoCredentials } from '../../config/keyword-data.config.js';
import { searchDataConfig } from '../../config/search-data.config.js';
import { createDataForSeoClient, type DataForSeoSerpClient } from '../keyword-data/dataforseo.client.js';
import type { ContentV3Store } from '../content-v3/store.js';
import { createLocationIndexProvider, type LocationIndexProvider } from './locations.js';
import { lookupSearchData, nationalRankingPages, searchDataCacheKey, type SearchDataDeps, type SearchDataRequest, type SearchDataResult } from './search-data.service.js';
import { collectRankingHeadings, type RankingHeadingsResult } from './ranking-headings.js';

let deps: SearchDataDeps | null = null;

export function liveSearchDataDeps(): SearchDataDeps {
  if (deps) return deps;
  const creds = dataForSeoCredentials();
  const cfg = searchDataConfig();
  const client: DataForSeoSerpClient | null = creds ? createDataForSeoClient({ ...creds, timeoutMs: cfg.timeoutMs }) : null;
  if (!client) console.warn('ℹ️ [search-data] DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD not set — the v3 title runs without search data.');
  const locations: LocationIndexProvider = createLocationIndexProvider({ client });
  deps = { client, locations, config: cfg };
  return deps;
}

/** Tests only. */
export function __resetSearchDataDeps(): void {
  deps = null;
}

export interface CachedSearchData extends SearchDataResult {
  cached: boolean;
}

/**
 * The lookup through the wizard session: the same keyword + place + language in the same session
 * reuses the stored result (Regenerate title, Approve title after a typed title), so DataForSEO is
 * paid once per session. A lookup where every call failed is not stored, so the next click retries.
 */
export async function sessionSearchData(
  store: ContentV3Store,
  ids: { userId: number; websiteId: number; sessionKey: string | null },
  req: SearchDataRequest,
  d: SearchDataDeps = liveSearchDataDeps(),
): Promise<CachedSearchData> {
  const key = searchDataCacheKey(req);
  if (ids.sessionKey) {
    const session = await store.getSession(ids.userId, ids.websiteId, ids.sessionKey);
    const hit = session?.search_data as { key?: string; result?: SearchDataResult } | undefined;
    if (hit?.key === key && hit.result) {
      console.log(`[search-data] session hit run=${ids.sessionKey} seed="${req.seed_keyword}" key="${key}"`);
      return { ...hit.result, cached: true };
    }
  }
  const result = await lookupSearchData(req, d);
  if (ids.sessionKey && result.meta.calls.some((c) => c.ok)) {
    await store.mergeSession(ids.userId, ids.websiteId, ids.sessionKey, { search_data: { key, result } });
  }
  return { ...result, cached: false };
}

/** 2.1: on unless CONTENT_V3_RANKING_HEADINGS is "off" / "false" / "0". */
export function rankingHeadingsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(off|false|0|no)$/i.test(String(env.CONTENT_V3_RANKING_HEADINGS ?? '').trim());
}

/**
 * 2.1 Ranking headings through the wizard session: kept with the search data key (same keyword,
 * place and language), so Regenerate and a changed title never fetch the pages again; a new keyword
 * gets a new key. Never throws: a failure is a result with no pages.
 */
export async function sessionRankingHeadings(
  store: ContentV3Store,
  ids: { userId: number; websiteId: number; sessionKey: string | null },
  req: SearchDataRequest,
  meta: SearchDataResult['meta'] | null | undefined,
  d: SearchDataDeps = liveSearchDataDeps(),
  opts: { env?: NodeJS.ProcessEnv; collect?: typeof collectRankingHeadings } = {},
): Promise<RankingHeadingsResult & { cached: boolean }> {
  const key = searchDataCacheKey(req);
  if (ids.sessionKey) {
    const session = await store.getSession(ids.userId, ids.websiteId, ids.sessionKey).catch(() => null);
    const hit = session?.ranking_headings as { key?: string; result?: RankingHeadingsResult } | undefined;
    if (hit?.key === key && hit.result) return { ...hit.result, cached: true };
  }
  const local = (meta?.ranking_pages ?? []).filter((p) => p.scope === 'local');
  const collect = opts.collect ?? collectRankingHeadings;
  const result = await collect(local, () => nationalRankingPages(req, meta, d), {
    enabled: rankingHeadingsEnabled(opts.env),
    runId: ids.sessionKey ?? undefined,
  }).catch((): RankingHeadingsResult => ({ pages: [], status: 'unavailable', used: 'none', tried: [], ms: 0 }));
  if (ids.sessionKey && result.status !== 'disabled') {
    await store.mergeSession(ids.userId, ids.websiteId, ids.sessionKey, { ranking_headings: { key, result } }).catch(() => undefined);
  }
  return { ...result, cached: false };
}
