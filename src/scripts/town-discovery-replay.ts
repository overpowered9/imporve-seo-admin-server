/**
 * Town-discovery replay test: does asking Google Ads for keyword ideas AT the user's town
 * (keywords_for_keywords) change the Keyword Finder's list enough to be worth one more request per
 * search?
 *
 * For each seed × town:
 *   A  today's Finder: Labs related_keywords (national, limit 100, depth 3) plus the seed,
 *      relevance-checked, priced at the town with one Google Ads search_volume request.
 *   T  Google Ads keywords_for_keywords for the seed AT the town (one request).
 *   N  the same at the country, once per seed. The control: it separates "the town searches for
 *      different things" from "Google's idea list is simply bigger than Labs' related graph".
 *
 * Every new keyword T adds is put in one bucket:
 *   geo_known_base   names a place, and without the place it is a keyword A or N already has —
 *                    we could build it ourselves (seed × town), no discovery needed
 *   geo_new_base     names a place, and the rest is new
 *   national_corpus  no place, and N has it: a bigger national list would have found it
 *   town_only        no place, and N does not have it: the only thing town discovery uniquely adds
 *
 * Then the "would the ~15 articles change?" proxy: keywords grouped into topics (place names and
 * near-me removed, plurals and word order folded), ranked by town volume (max, not sum: Google
 * reports one figure for close variants). top15(A) against top15(A + T).
 *
 * Every API response is saved under the output folder and re-used on a re-run, so the analysis can
 * change without paying again. Writes nothing to any database: relevance uses the in-code prompt and
 * a file cache. Google Ads calls are spaced 7.5 s apart (8 a minute), leaving production a third of
 * the account's 12-a-minute limit.
 *
 *   npm run keyword-finder:town-replay -- --pilot      1 seed × 1 town
 *   npm run keyword-finder:town-replay                 the full set
 *   ... -- --out data/town-replay/<dir>                re-use (or continue) a run
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/config.js';
import { dataForSeoCredentials } from '../config/keyword-data.config.js';
import { TOWN_LOCATION_TYPES } from '../config/search-data.config.js';
import {
  ADS_MAX_KEYWORDS_PER_TASK,
  createDataForSeoClient,
  isAdsKeywordAcceptable,
  type DfsAdsSearchVolumeItem,
  type DfsLocation,
  type DfsRelatedKeywordsResult,
} from '../services/keyword-data/dataforseo.client.js';
import { anthropicProviderCall } from '../services/model-call.js';
import { checkRelevance, createMemoryRelevanceCache, type BusinessContext } from '../services/keyword-data/keyword-relevance.js';
import { normalizeKeyword } from '../services/keyword-data/keyword-data.types.js';
import { SCORING_DEFAULTS } from '../services/keyword-data/keyword-scoring.js';
import { isNearMe } from '../services/keyword-data/keyword-near-me.js';

// ---------- the test set ----------

const SEEDS: Array<{ seed: string; business: BusinessContext }> = [
  { seed: 'water heater repair', business: { niche: 'plumbing', business_type: 'plumber' } },
  { seed: 'ac repair', business: { niche: 'heating and air conditioning', business_type: 'HVAC contractor' } },
  { seed: 'roof repair', business: { niche: 'roofing', business_type: 'roofing contractor' } },
  { seed: 'teeth whitening', business: { niche: 'dentistry', business_type: 'dentist' } },
  { seed: 'pest control', business: { niche: 'pest control', business_type: 'pest control company' } },
  { seed: 'personal injury lawyer', business: { niche: 'personal injury law', business_type: 'law firm' } },
  { seed: 'auto repair', business: { niche: 'auto repair', business_type: 'auto repair shop' } },
  { seed: 'house cleaning', business: { niche: 'house cleaning', business_type: 'cleaning service' } },
  { seed: 'lawn care', business: { niche: 'lawn care', business_type: 'landscaping company' } },
  { seed: 'dog grooming', business: { niche: 'pet grooming', business_type: 'dog groomer' } },
];

type TownSize = 'big' | 'mid' | 'small';
const TOWNS: Array<{ name: string; size: TownSize }> = [
  { name: 'Houston,Texas,United States', size: 'big' },
  { name: 'Waco,Texas,United States', size: 'mid' },
  { name: 'Kerrville,Texas,United States', size: 'small' },
  { name: 'Seattle,Washington,United States', size: 'big' },
  { name: 'Spokane,Washington,United States', size: 'mid' },
  { name: 'Walla Walla,Washington,United States', size: 'small' },
];

const COUNTRY_ISO = 'us';
const COUNTRY_CODE = 2840;
const LANGUAGE = 'en';
const A_LIMIT = 100; // the Finder's list size
const A_DEPTH = 3; // FINDER_DEFAULTS.depthForLimit(100)
const FLOOR = SCORING_DEFAULTS.minVolume.local; // 20: the local volume floor the Finder scores against
const TOP_N = 15; // articles per list
const T_RELEVANCE_CAP = 150; // new T keywords relevance-checked per pair, highest volume first
const ADS_MIN_GAP_MS = 7_500;
const DFS_BUDGET_USD = 30;
const CLAUDE_BUDGET_USD = 10;

const STATE_ABBR: Record<string, string> = {
  Alabama: 'al', Alaska: 'ak', Arizona: 'az', Arkansas: 'ar', California: 'ca', Colorado: 'co', Connecticut: 'ct',
  Delaware: 'de', Florida: 'fl', Georgia: 'ga', Hawaii: 'hi', Idaho: 'id', Illinois: 'il', Indiana: 'in', Iowa: 'ia',
  Kansas: 'ks', Kentucky: 'ky', Louisiana: 'la', Maine: 'me', Maryland: 'md', Massachusetts: 'ma', Michigan: 'mi',
  Minnesota: 'mn', Mississippi: 'ms', Missouri: 'mo', Montana: 'mt', Nebraska: 'ne', Nevada: 'nv', 'New Hampshire': 'nh',
  'New Jersey': 'nj', 'New Mexico': 'nm', 'New York': 'ny', 'North Carolina': 'nc', 'North Dakota': 'nd', Ohio: 'oh',
  Oklahoma: 'ok', Oregon: 'or', Pennsylvania: 'pa', 'Rhode Island': 'ri', 'South Carolina': 'sc', 'South Dakota': 'sd',
  Tennessee: 'tn', Texas: 'tx', Utah: 'ut', Vermont: 'vt', Virginia: 'va', Washington: 'wa', 'West Virginia': 'wv',
  Wisconsin: 'wi', Wyoming: 'wy',
};
const NEAR_PHRASES = ['near me', 'nearby', 'near by', 'in my area', 'close to me', 'around me', 'closest'];
const TOPIC_STOPWORDS = new Set(['in', 'for', 'the', 'a', 'an', 'of', 'to', 'my', 'me', 'near', 'on', 'at', 'and', 'with', 'by', 'from', 'around', 'close']);
/** Place names that are also ordinary words in these niches. Extended after reading the pilot's matches. */
const PLACE_NAME_EXCLUDE = new Set<string>(['lawn', 'pest', 'auto', 'house', 'roof', 'dog', 'water', 'teeth', 'care', 'clean', 'commerce', 'mobile', 'normal', 'energy', 'harmony', 'liberty', 'industry', 'progress', 'friendship', 'opportunity']);

// ---------- args, output, disk cache ----------

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const PILOT = flag('pilot');
const OUT = path.resolve(opt('out') ?? path.join('data', 'town-replay', `run-${new Date().toISOString().slice(0, 10)}`));
fs.mkdirSync(path.join(OUT, 'raw'), { recursive: true });

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const readJson = <T>(p: string): T | null => (fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')) as T) : null);
const writeJson = (p: string, v: unknown) => fs.writeFileSync(p, JSON.stringify(v, null, 1));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class BudgetError extends Error {}

const spend = { dfs: 0, claude: 0 };
const fullRunCost = { dfs: 0, claude: 0 };
const callStats = new Map<string, { calls: number; fresh: number; cost: number; latencyMs: number }>();
function recordCall(endpoint: string, cost: number, latencyMs: number, fresh: boolean) {
  const s = callStats.get(endpoint) ?? { calls: 0, fresh: 0, cost: 0, latencyMs: 0 };
  s.calls += 1;
  s.cost += cost;
  s.latencyMs += latencyMs;
  if (fresh) s.fresh += 1;
  callStats.set(endpoint, s);
  fullRunCost.dfs += cost;
  if (fresh) spend.dfs += cost;
}

interface Stored<T> { data: T; cost: number; latencyMs: number; at: string }

/** Load a saved response, or make the call, save it and count its cost. */
async function cached<T>(name: string, endpoint: string, fetcher: () => Promise<{ data: T; cost: number; latencyMs: number }>): Promise<T> {
  const file = path.join(OUT, 'raw', `${name}.json`);
  const hit = readJson<Stored<T>>(file);
  if (hit) {
    recordCall(endpoint, hit.cost, hit.latencyMs, false);
    return hit.data;
  }
  if (spend.dfs >= DFS_BUDGET_USD) throw new BudgetError(`DataForSEO budget of $${DFS_BUDGET_USD} reached`);
  const r = await fetcher();
  writeJson(file, { data: r.data, cost: r.cost, latencyMs: r.latencyMs, at: new Date().toISOString() } satisfies Stored<T>);
  recordCall(endpoint, r.cost, r.latencyMs, true);
  return r.data;
}

let lastAdsStart = 0;
async function adsSlot() {
  const wait = lastAdsStart + ADS_MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastAdsStart = Date.now();
}

// ---------- clients ----------

const creds = dataForSeoCredentials();
if (!creds) throw new Error('DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD are not set');
const client = createDataForSeoClient({ ...creds, timeoutMs: 60_000, maxRetries: 3, retryBackoffMs: 600 });

/** Ads items stored compactly: [keyword, volume]. */
type VolRow = [string, number | null];
const compact = (items: DfsAdsSearchVolumeItem[]): VolRow[] =>
  items.map((i) => [normalizeKeyword(i?.keyword), typeof i?.search_volume === 'number' ? i.search_volume : null] as VolRow).filter((r) => r[0]);

async function adsIdeas(seed: string, locationCode: number, label: string): Promise<VolRow[]> {
  return cached(`k4k_${slug(seed)}_${label}`, 'ads_keywords_for_keywords', async () => {
    await adsSlot();
    const r = await client.adsKeywordsForKeywords({ keywords: [seed], location_code: locationCode, language_code: LANGUAGE });
    return { data: compact(r.result), cost: r.cost, latencyMs: r.latencyMs };
  });
}

async function adsVolumes(seed: string, keywords: string[], locationCode: number, label: string): Promise<VolRow[]> {
  const ok = keywords.filter(isAdsKeywordAcceptable).slice(0, ADS_MAX_KEYWORDS_PER_TASK);
  if (!ok.length) return [];
  return cached(`sv_${slug(seed)}_${label}`, 'ads_search_volume', async () => {
    await adsSlot();
    const r = await client.adsSearchVolume({ keywords: ok, location_code: locationCode, language_code: LANGUAGE });
    return { data: compact(r.result), cost: r.cost, latencyMs: r.latencyMs };
  });
}

async function labsRelated(seed: string): Promise<Array<[string, number | null]>> {
  return cached(`related_${slug(seed)}`, 'labs_related_keywords', async () => {
    const r = await client.relatedKeywords({ keyword: seed, location_code: COUNTRY_CODE, language_code: LANGUAGE, limit: A_LIMIT, depth: A_DEPTH });
    const rows: Array<[string, number | null]> = [];
    for (const res of r.result as DfsRelatedKeywordsResult[]) {
      for (const item of res?.items ?? []) {
        const k = normalizeKeyword(item?.keyword_data?.keyword);
        const v = item?.keyword_data?.keyword_info?.search_volume;
        if (k) rows.push([k, typeof v === 'number' ? v : null]);
      }
    }
    return { data: rows, cost: r.cost, latencyMs: r.latencyMs };
  });
}

async function locations(): Promise<DfsLocation[]> {
  return cached('locations_us', 'ads_locations', async () => {
    const r = await client.adsLocations(COUNTRY_ISO);
    return { data: r.result, cost: r.cost, latencyMs: r.latencyMs };
  });
}

/** Relevance with a file cache per seed, so a re-run never pays Claude twice for a keyword. */
async function relevance(seed: string, business: BusinessContext, keywords: string[]): Promise<Map<string, boolean | null>> {
  const file = path.join(OUT, 'raw', `relevance_${slug(seed)}.json`);
  const store = readJson<Record<string, { customer_search: boolean | null; reason: string }>>(file) ?? {};
  const todo = [...new Set(keywords)].filter((k) => !(k in store));
  if (todo.length) {
    if (spend.claude >= CLAUDE_BUDGET_USD) throw new BudgetError(`Claude budget of $${CLAUDE_BUDGET_USD} reached`);
    const r = await checkRelevance(todo, business, {
      model: config.anthropicModel,
      call: anthropicProviderCall,
      cache: createMemoryRelevanceCache(),
      log: (l) => (l.includes('failed') || l.includes('missing') ? console.log(l) : undefined),
    });
    spend.claude += r.cost_usd ?? 0;
    for (const k of todo) {
      const v = r.verdicts.get(k);
      store[k] = { customer_search: v?.customer_search ?? null, reason: v?.reason ?? '' };
    }
    writeJson(file, store);
  }
  return new Map(keywords.map((k) => [k, store[k]?.customer_search ?? null]));
}

// ---------- geography: what counts as a place ----------

interface GeoContext {
  town: string;
  state: string;
  /** Place phrases (lower case): the state's towns and counties, the state, its abbreviation, near-me phrases. */
  places: Set<string>;
  maxWords: number;
  /** Words of the seed: never read as a place, whatever Google calls a town. */
  seedTokens: Set<string>;
}

const geoMemo = new Map<number, Omit<GeoContext, 'seedTokens'>>();

function geoContext(all: DfsLocation[], townRow: DfsLocation, seedTokens: Set<string>): GeoContext {
  const memo = geoMemo.get(townRow.location_code);
  if (memo) return { ...memo, seedTokens };
  const byCode = new Map(all.map((l) => [l.location_code, l]));
  const [townName, stateName] = townRow.location_name.split(',');
  const state = all.find((l) => l.location_name === `${stateName},United States`);
  if (!state) throw new Error(`no state row for ${stateName}`);
  const inState = (l: DfsLocation) => {
    let cur: DfsLocation | undefined = l;
    for (let i = 0; cur && i < 6; i += 1) {
      if (cur.location_code_parent === state.location_code) return true;
      cur = cur.location_code_parent ? byCode.get(cur.location_code_parent) : undefined;
    }
    return false;
  };
  const places = new Set<string>();
  for (const l of all) {
    const type = String(l.location_type ?? '');
    if (!(TOWN_LOCATION_TYPES.has(type) || type === 'County') || !inState(l)) continue;
    const name = l.location_name.split(',')[0].toLowerCase().trim();
    if (name.length < 4 || PLACE_NAME_EXCLUDE.has(name)) continue;
    places.add(name);
  }
  places.add(townName.toLowerCase());
  places.add(stateName.toLowerCase());
  const abbr = STATE_ABBR[stateName];
  if (abbr) places.add(abbr);
  for (const p of NEAR_PHRASES) places.add(p);
  const maxWords = Math.max(...[...places].map((p) => p.split(' ').length));
  const base = { town: townName, state: stateName, places, maxWords };
  geoMemo.set(townRow.location_code, base);
  return { ...base, seedTokens };
}

/** Split a keyword into the place phrases it names and the words left over (longest phrase first). */
function splitPlaces(k: string, geo: GeoContext): { places: string[]; rest: string[] } {
  const toks = k.split(/\s+/).filter(Boolean);
  const places: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < toks.length; ) {
    let n = Math.min(geo.maxWords, toks.length - i);
    for (; n >= 1; n -= 1) {
      const phrase = toks.slice(i, i + n).join(' ');
      if (geo.places.has(phrase) && !(n === 1 && geo.seedTokens.has(phrase))) break;
    }
    if (n >= 1) {
      places.push(toks.slice(i, i + n).join(' '));
      i += n;
    } else {
      if (/^\d{5}$/.test(toks[i])) places.push(toks[i]);
      else rest.push(toks[i]);
      i += 1;
    }
  }
  return { places, rest };
}

function placeMatches(k: string, geo: GeoContext): string[] {
  return splitPlaces(k, geo).places;
}

function topicKey(k: string, geo: GeoContext): string {
  const toks = splitPlaces(k, geo)
    .rest.filter((t) => !TOPIC_STOPWORDS.has(t))
    .map((t) => (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t));
  return [...new Set(toks)].sort().join(' ');
}

/** Topics ranked by town volume (max over the topic's keywords), at or above the floor. */
function topTopics(rows: Array<{ keyword: string; volume: number | null }>, geo: GeoContext, n: number) {
  const best = new Map<string, { volume: number; keyword: string }>();
  for (const r of rows) {
    if (r.volume === null || r.volume < FLOOR) continue;
    const t = topicKey(r.keyword, geo);
    if (!t) continue;
    const cur = best.get(t);
    if (!cur || r.volume > cur.volume) best.set(t, { volume: r.volume, keyword: r.keyword });
  }
  return [...best.entries()]
    .sort((a, b) => b[1].volume - a[1].volume || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([topic, v]) => ({ topic, ...v }));
}

// ---------- one pair ----------

type Bucket = 'geo_known_base' | 'geo_new_base' | 'national_corpus' | 'town_only';
const BUCKETS: Bucket[] = ['geo_known_base', 'geo_new_base', 'national_corpus', 'town_only'];

interface PairResult {
  seed: string;
  town: string;
  size: TownSize;
  a: { keywords: number; relevant: number; priced_positive: number; at_floor: number };
  t: { ideas: number; positive: number; at_floor: number; new_at_floor: number; new_checked: number; new_relevant: number; new_near_me: number; over_cap: number };
  buckets: Record<Bucket, number>;
  top_a: number;
  top_at: number;
  changed: number;
  changed_by: Record<Bucket | 'in_a_reranked', number>;
  changed_share: number | null;
  town_unique_share: number | null;
  samples: Record<Bucket, Array<[string, number]>>;
  changed_topics: Array<{ topic: string; keyword: string; volume: number; origin: Bucket | 'in_a_reranked' }>;
  place_hits: Record<string, number>;
}

const allVolumes: number[] = [];

async function runPair(
  s: { seed: string; business: BusinessContext },
  town: { name: string; size: TownSize },
  townRow: DfsLocation,
  all: DfsLocation[],
  nSet: Set<string>,
  aList: string[],
  aRelevant: Map<string, boolean | null>,
): Promise<PairResult> {
  const seedTokens = new Set(s.seed.split(/\s+/));
  const geo = geoContext(all, townRow, seedTokens);
  const label = slug(geo.town);

  const aKeep = aList.filter((k) => aRelevant.get(k) === true);
  const aVol = new Map(await adsVolumes(s.seed, aKeep, townRow.location_code, label));
  const tRows = await adsIdeas(s.seed, townRow.location_code, label);
  for (const v of aVol.values()) if (v && v > 0) allVolumes.push(v);
  for (const [, v] of tRows) if (v && v > 0) allVolumes.push(v);

  const aSet = new Set(aList);
  const tVol = new Map(tRows);
  const newAtFloor = tRows
    .filter(([k, v]) => !aSet.has(k) && v !== null && v >= FLOOR)
    .sort((x, y) => (y[1] ?? 0) - (x[1] ?? 0));
  const toCheck = newAtFloor.slice(0, T_RELEVANCE_CAP).map(([k]) => k);
  const tRelevant = await relevance(s.seed, s.business, toCheck);
  const tNew = toCheck.filter((k) => tRelevant.get(k) === true);

  // Topics A or N already know, to tell a place-named keyword we could build from one we could not.
  const knownTopics = new Set([...aList, ...nSet].map((k) => topicKey(k, geo)));
  const bucketOf = new Map<string, Bucket>();
  const placeHits: Record<string, number> = {};
  for (const k of tNew) {
    const places = placeMatches(k, geo);
    for (const p of places) placeHits[p] = (placeHits[p] ?? 0) + 1;
    const b: Bucket = places.length
      ? knownTopics.has(topicKey(k, geo)) ? 'geo_known_base' : 'geo_new_base'
      : nSet.has(k) ? 'national_corpus' : 'town_only';
    bucketOf.set(k, b);
  }
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Record<Bucket, number>;
  const samples = Object.fromEntries(BUCKETS.map((b) => [b, [] as Array<[string, number]>])) as Record<Bucket, Array<[string, number]>>;
  for (const k of tNew) {
    const b = bucketOf.get(k)!;
    buckets[b] += 1;
    if (samples[b].length < 12) samples[b].push([k, tVol.get(k) ?? 0]);
  }

  // Near-me searches leave the post ideas for the Business Profile tip in the Finder (change 4),
  // so they are not article topics here either.
  const aRows = aKeep.filter((k) => !isNearMe(k)).map((k) => ({ keyword: k, volume: aVol.get(k) ?? null }));
  const atRows = [...aRows, ...tNew.filter((k) => !isNearMe(k)).map((k) => ({ keyword: k, volume: tVol.get(k) ?? null }))];
  const topA = topTopics(aRows, geo, TOP_N);
  const topAT = topTopics(atRows, geo, TOP_N);
  const topASet = new Set(topA.map((t) => t.topic));
  const aTopics = new Set(aKeep.map((k) => topicKey(k, geo)));
  const changedTopics = topAT
    .filter((t) => !topASet.has(t.topic))
    .map((t) => ({ ...t, origin: aTopics.has(t.topic) ? ('in_a_reranked' as const) : bucketOf.get(t.keyword) ?? ('in_a_reranked' as const) }));
  const changedBy = { in_a_reranked: 0, geo_known_base: 0, geo_new_base: 0, national_corpus: 0, town_only: 0 };
  for (const c of changedTopics) changedBy[c.origin] += 1;
  const unique = changedBy.town_only + changedBy.geo_new_base;

  const aPositive = aKeep.filter((k) => (aVol.get(k) ?? 0) > 0).length;
  return {
    seed: s.seed,
    town: geo.town,
    size: town.size,
    a: { keywords: aList.length, relevant: aKeep.length, priced_positive: aPositive, at_floor: aKeep.filter((k) => (aVol.get(k) ?? 0) >= FLOOR).length },
    t: {
      ideas: tRows.length,
      positive: tRows.filter(([, v]) => (v ?? 0) > 0).length,
      at_floor: tRows.filter(([, v]) => (v ?? 0) >= FLOOR).length,
      new_at_floor: newAtFloor.length,
      new_checked: toCheck.length,
      new_relevant: tNew.length,
      new_near_me: tNew.filter((k) => isNearMe(k)).length,
      over_cap: Math.max(0, newAtFloor.length - T_RELEVANCE_CAP),
    },
    buckets,
    top_a: topA.length,
    top_at: topAT.length,
    changed: changedTopics.length,
    changed_by: changedBy,
    changed_share: topAT.length ? changedTopics.length / topAT.length : null,
    town_unique_share: topAT.length ? unique / topAT.length : null,
    samples,
    changed_topics: changedTopics,
    place_hits: placeHits,
  };
}

// ---------- report ----------

const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 100)}%`);
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function report(results: PairResult[], partial: string | null): string {
  const L: string[] = [];
  L.push('# Town-discovery replay test', '');
  L.push(`Run folder: \`${path.relative(process.cwd(), OUT)}\` · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · ${results.length} seed × town pairs${PILOT ? ' (pilot)' : ''}`);
  if (partial) L.push('', `**Stopped early:** ${partial}. Re-run with \`--out\` to continue from the saved responses.`);
  L.push('', `Floor ${FLOOR} searches a month (the Finder's local floor). Top ${TOP_N} topics = the ~${TOP_N} articles.`, '');

  L.push('## Result by town size', '');
  L.push('| Size | Pairs | Median changed (of top 15) | Median only-town-discovery share | Pairs with only-town ≥ 10% | Median T ideas ≥ floor | Median A rows priced > 0 |');
  L.push('|---|---|---|---|---|---|---|');
  for (const size of ['big', 'mid', 'small', 'all'] as const) {
    const rs = size === 'all' ? results : results.filter((r) => r.size === size);
    if (!rs.length) continue;
    const ch = rs.map((r) => r.changed_share).filter((x): x is number => x !== null);
    const un = rs.map((r) => r.town_unique_share).filter((x): x is number => x !== null);
    L.push(
      `| ${size} | ${rs.length} | ${pct(median(ch))} | ${pct(median(un))} | ${un.filter((x) => x >= 0.1).length} / ${rs.length} | ${median(rs.map((r) => r.t.at_floor))} | ${median(rs.map((r) => r.a.priced_positive))} of ${median(rs.map((r) => r.a.relevant))} |`,
    );
  }
  L.push('', '"Only-town-discovery share" counts changed topics that came from `town_only` or `geo_new_base` keywords: the ones no national list or seed × town construction would have produced.', '');

  L.push('## Where the new keywords come from (all pairs)', '');
  const tot = Object.fromEntries(BUCKETS.map((b) => [b, results.reduce((n, r) => n + r.buckets[b], 0)])) as Record<Bucket, number>;
  const totAll = BUCKETS.reduce((n, b) => n + tot[b], 0);
  L.push('| Bucket | Relevant new keywords ≥ floor | Share |', '|---|---|---|');
  for (const b of BUCKETS) L.push(`| ${b} | ${tot[b]} | ${pct(totAll ? tot[b] / totAll : null)} |`);
  L.push('');
  const chTot = { in_a_reranked: 0, geo_known_base: 0, geo_new_base: 0, national_corpus: 0, town_only: 0 };
  for (const r of results) for (const [k, v] of Object.entries(r.changed_by)) chTot[k as keyof typeof chTot] += v;
  L.push('Changed top-15 topics, by origin:', '');
  L.push('| Origin | Topics |', '|---|---|');
  for (const [k, v] of Object.entries(chTot)) L.push(`| ${k} | ${v} |`);
  L.push('');

  L.push('## Per pair', '');
  L.push('| Seed | Town | Size | A relevant / priced > 0 / ≥ floor | T ideas / ≥ floor | New relevant (near-me) | geo_known / geo_new / national / town_only | Top 15 A → A+T | Changed | Only-town |');
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    L.push(
      `| ${r.seed} | ${r.town} | ${r.size} | ${r.a.relevant} / ${r.a.priced_positive} / ${r.a.at_floor} | ${r.t.ideas} / ${r.t.at_floor} | ${r.t.new_relevant} (${r.t.new_near_me})${r.t.over_cap ? ` +${r.t.over_cap} unchecked` : ''} | ${BUCKETS.map((b) => r.buckets[b]).join(' / ')} | ${r.top_a} → ${r.top_at} | ${r.changed} (${pct(r.changed_share)}) | ${pct(r.town_unique_share)} |`,
    );
  }
  L.push('');

  L.push('## Samples (for a human check of the buckets)', '');
  for (const b of BUCKETS) {
    const rows = results.flatMap((r) => r.samples[b].map(([k, v]) => `${k} (${v}, ${r.town})`));
    L.push(`**${b}** — ${rows.length ? rows.slice(0, 30).join(' · ') : 'none'}`, '');
  }
  const hits: Record<string, number> = {};
  for (const r of results) for (const [p, n] of Object.entries(r.place_hits)) hits[p] = (hits[p] ?? 0) + n;
  L.push(`**Place names matched** (audit for ordinary words wrongly read as places): ${Object.entries(hits).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([p, n]) => `${p} ×${n}`).join(', ') || 'none'}`, '');

  L.push('## Are Google Ads volumes rounded?', '');
  const distinct = new Map<number, number>();
  for (const v of allVolumes) distinct.set(v, (distinct.get(v) ?? 0) + 1);
  const notTen = allVolumes.filter((v) => v % 10 !== 0).length;
  L.push(`${allVolumes.length} positive volumes took **${distinct.size} distinct values**; ${notTen} are not a multiple of 10.`);
  L.push(`Smallest values: ${[...distinct.keys()].sort((a, b) => a - b).slice(0, 25).join(', ')}.`, '');

  L.push('## Cost and time', '');
  L.push('| Endpoint | Calls | Fresh this run | Total cost | Per call | Mean latency |', '|---|---|---|---|---|---|');
  for (const [ep, s] of callStats) L.push(`| ${ep} | ${s.calls} | ${s.fresh} | $${s.cost.toFixed(4)} | $${(s.cost / s.calls).toFixed(4)} | ${Math.round(s.latencyMs / s.calls)} ms |`);
  L.push('', `DataForSEO, whole run: $${fullRunCost.dfs.toFixed(2)} (spent this invocation: $${spend.dfs.toFixed(2)}). Claude relevance spent this invocation: $${spend.claude.toFixed(2)} (model ${config.anthropicModel}).`);
  return L.join('\n');
}

// ---------- main ----------

async function main() {
  console.log(`[town-replay] out=${OUT}${PILOT ? ' (pilot)' : ''}`);
  const all = await locations();
  const towns = (PILOT ? [TOWNS[4]] : TOWNS).map((t) => {
    const row = all.find((l) => l.location_name === t.name);
    if (!row) {
      const near = all.filter((l) => l.location_name.startsWith(t.name.split(',')[0])).slice(0, 5).map((l) => `${l.location_name} (${l.location_type})`);
      throw new Error(`"${t.name}" is not a Google Ads location. Close: ${near.join('; ') || 'none'}`);
    }
    return { ...t, row };
  });
  const seeds = PILOT ? [SEEDS[0]] : SEEDS;

  const results: PairResult[] = [];
  let partial: string | null = null;
  try {
    for (const s of seeds) {
      const related = await labsRelated(s.seed);
      const aList = [...new Set([normalizeKeyword(s.seed), ...related.map(([k]) => k)])].filter(Boolean).slice(0, A_LIMIT);
      const aRelevant = await relevance(s.seed, s.business, aList);
      const nRows = await adsIdeas(s.seed, COUNTRY_CODE, 'us');
      for (const [, v] of nRows) if (v && v > 0) allVolumes.push(v);
      const nSet = new Set(nRows.map(([k]) => k));
      for (const t of towns) {
        const r = await runPair(s, t, t.row, all, nSet, aList, aRelevant);
        results.push(r);
        console.log(
          `[town-replay] ${s.seed} @ ${r.town}: T ideas ${r.t.ideas} (≥floor ${r.t.at_floor}), new relevant ${r.t.new_relevant}, ` +
            `buckets ${BUCKETS.map((b) => `${b}=${r.buckets[b]}`).join(' ')}, top15 changed ${r.changed}/${r.top_at}, only-town ${pct(r.town_unique_share)} ` +
            `| spent dfs $${spend.dfs.toFixed(2)} claude $${spend.claude.toFixed(2)}`,
        );
      }
    }
  } catch (err) {
    if (!(err instanceof BudgetError)) {
      partial = `error: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`[town-replay] ${partial}`);
    } else {
      partial = err.message;
    }
  }

  writeJson(path.join(OUT, 'results.json'), { pilot: PILOT, partial, results });
  fs.writeFileSync(path.join(OUT, 'report.md'), report(results, partial));
  console.log(`[town-replay] wrote ${path.join(OUT, 'report.md')}`);
  process.exit(partial && !results.length ? 1 : 0);
}

await main();
