/**
 * 2.1 Ranking headings ("Content v3: changes to apply", 23 Nov 2026). No AI call.
 *
 * After the search data lookup, code fetches the h2 and h3 headings of the top ranking pages and
 * sends them to the Planner as <ranking_headings> (5.4: coverage only; the Writer never sees them).
 * When the local ranking pages are directories, or fewer than three are article pages, the national
 * ranking pages from the town-trimmed call are used instead.
 *
 * How a page is reached (spike R1, 27 Nov, _work/audit/spike/SPIKE.md): DataForSEO gives every
 * organic result as an opaque https://google.com/goto?url=… redirect. Following it (Google hosts
 * only, a few hops) reaches the real page; the breadcrumb holds display text, not a path. So:
 *   1. classify each result by its site (extractSite) and title BEFORE any request: directories,
 *      video, social and Q&A sites are never fetched;
 *   2. resolve the redirect of the article candidates;
 *   3. fetch each page once, guarded (below), and read its h2/h3 headings with cheerio.
 *
 * Guard on every request (SSRF): http/https only; default ports only; the host is resolved by our
 * own lookup and every address must be public (no loopback, private, link-local, CGNAT, multicast
 * or reserved range, IPv4 or IPv6), and the connection uses that checked address; redirects are
 * followed by hand, each hop checked again, at most 4; a timeout per request; the body is read up to
 * a byte cap; no cookies, no credentials. A page that fails any check is skipped.
 *
 * Nothing here blocks the article: no page, no tag (the empty-tag rule), and the Planner works from
 * the search data and research as before. Switch: CONTENT_V3_RANKING_HEADINGS=off.
 */
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import { load } from 'cheerio';
import { isUgcSite } from '../keyword-data/serp-signal.service.js';
import type { RankingHeadingsPage, Scope } from '../content-v3-steps/types.js';

export interface RankingCandidate {
  title: string;
  /** As DataForSEO gives it (usually a google.com/goto redirect). */
  url: string;
  /** extractSite(): the real host, from the breadcrumb or website_name. */
  site: string;
  scope: Scope;
  /** As DataForSEO gives it ("https://www.homeguide.com › costs › water-heater-repair-cost"). */
  breadcrumb?: string;
}

export type PageKind = 'article' | 'directory' | 'video' | 'social' | 'shop';

/** Listings, review and booking directories, lead-generation marketplaces (never an article). */
export const DIRECTORY_SITES = [
  'yelp.com', 'yellowpages.com', 'angi.com', 'angieslist.com', 'thumbtack.com', 'homeadvisor.com', 'bbb.org', 'tripadvisor.com',
  'classpass.com', 'mindbodyonline.com', 'mindbody.io', 'groupon.com', 'nextdoor.com', 'houzz.com', 'porch.com', 'bark.com',
  'mapquest.com', 'manta.com', 'superpages.com', 'citysearch.com', 'foursquare.com', 'zocdoc.com', 'healthgrades.com',
  'vitals.com', 'webmd.com/find', 'avvo.com', 'findlaw.com', 'justia.com', 'lawyers.com', 'martindale.com', 'opentable.com',
  'expertise.com', 'threebestrated.com', 'birdeye.com', 'trustpilot.com', 'care.com', 'rover.com', 'taskrabbit.com', 'zillow.com',
  'realtor.com', 'redfin.com', 'indeed.com', 'glassdoor.com', 'linkedin.com', 'google.com', 'maps.google.com', 'apple.com/maps',
];
const VIDEO_SITES = ['youtube.com', 'youtu.be', 'vimeo.com', 'tiktok.com', 'dailymotion.com'];
const SHOP_SITES = ['amazon.com', 'ebay.com', 'etsy.com', 'walmart.com', 'target.com', 'homedepot.com', 'lowes.com'];
/** "10 best yoga studios in …", "top 7 plumbers near you": a listicle of providers is a directory. */
const LISTICLE = /^\s*(?:the\s+)?(?:\d+|ten|five|seven)\s+(?:best|top)\b|\b(?:best|top)\s+\d+\b|\bnear\s+(?:me|you)\b/i;

const hostMatches = (site: string, list: string[]) => {
  const s = site.toLowerCase().replace(/^www\./, '');
  return list.some((d) => (d.includes('/') ? s === d.split('/')[0] : s === d || s.endsWith(`.${d}`)));
};

export function classifyPage(c: Pick<RankingCandidate, 'site' | 'title'>): PageKind {
  const site = String(c.site ?? '').toLowerCase();
  if (hostMatches(site, VIDEO_SITES)) return 'video';
  if (isUgcSite(site)) return 'social';
  if (hostMatches(site, SHOP_SITES)) return 'shop';
  if (hostMatches(site, DIRECTORY_SITES) || LISTICLE.test(String(c.title ?? ''))) return 'directory';
  return 'article';
}

export interface ChoosePagesResult {
  pages: RankingCandidate[];
  used: 'local' | 'national' | 'none';
  localArticles: number;
}

/**
 * The doc's rule: the local article pages when at least `need` of them are articles; otherwise the
 * national ones. National results are loaded only when needed (13.2 default: no extra call
 * otherwise).
 */
export async function chooseRankingPages(
  local: RankingCandidate[],
  loadNational: () => Promise<RankingCandidate[]>,
  need = 3,
): Promise<ChoosePagesResult> {
  const localArticles = local.filter((c) => c.scope === 'local' && classifyPage(c) === 'article');
  if (localArticles.length >= need) return { pages: localArticles, used: 'local', localArticles: localArticles.length };
  const national = (await loadNational().catch(() => [])).filter((c) => classifyPage(c) === 'article');
  if (national.length) return { pages: national, used: 'national', localArticles: localArticles.length };
  return { pages: [], used: 'none', localArticles: localArticles.length };
}

// ------------------------------------------------------------------ guarded HTTP

/** True when an IP address is one we must never connect to (loopback, private, reserved…). */
export function isPrivateAddress(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && [0, 2].includes(Number(ip.split('.')[2]))))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && Number(ip.split('.')[2]) === 100))) ||
      (a === 203 && b === 0 && Number(ip.split('.')[2]) === 113)
    );
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x === '::' || x === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPrivateAddress(mapped[1]);
    return /^(?:f[cd]|fe[89ab]|ff|2001:db8|64:ff9b)/.test(x.replace(/^0+/, ''));
  }
  return true; // not an IP at all: refuse
}

type LookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;
const systemLookup: LookupFn = (hostname) => dns.promises.lookup(hostname, { all: true });

export interface GuardedGetOptions {
  timeoutMs?: number;
  maxBytes?: number;
  /** Follow redirects (re-checked per hop) up to this many. */
  maxRedirects?: number;
  /** Stop following once a hop leaves these hosts (used to resolve google.com/goto). */
  followWhileHost?: RegExp;
  lookup?: LookupFn;
  /** Tests: replace the network request. */
  request?: (url: URL, address: { address: string; family: number }, opts: { timeoutMs: number; maxBytes: number }) => Promise<RawResponse>;
}

export interface RawResponse {
  status: number;
  location: string | null;
  contentType: string;
  body: string;
}

export interface GuardedResult {
  /** The last URL requested. */
  url: string;
  status: number;
  contentType: string;
  body: string;
  /** A redirect that was not followed (followWhileHost stopped it): the next address. */
  location: string | null;
}

export class GuardError extends Error {
  constructor(public reason: string) {
    super(reason);
  }
}

function nodeRequest(url: URL, address: { address: string; family: number }, opts: { timeoutMs: number; maxBytes: number }): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      url,
      {
        method: 'GET',
        // The connection uses the address we checked, so a second DNS answer cannot redirect it.
        // Node may ask for every address (autoSelectFamily); answer both forms with the one we checked.
        lookup: (_h: string, o: { all?: boolean } | undefined, cb: (err: Error | null, addr: unknown, fam?: number) => void) =>
          o && o.all ? cb(null, [{ address: address.address, family: address.family }]) : cb(null, address.address, address.family),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ImproveSEO-headings/1.0)', Accept: 'text/html,application/xhtml+xml', 'Accept-Encoding': 'identity' },
        timeout: opts.timeoutMs,
      } as http.RequestOptions,
      (res) => {
        const status = res.statusCode ?? 0;
        const location = typeof res.headers.location === 'string' ? res.headers.location : null;
        const contentType = String(res.headers['content-type'] ?? '');
        if ((status >= 300 && status < 400) || !/text\/html|application\/xhtml/i.test(contentType)) {
          res.resume();
          resolve({ status, location, contentType, body: '' });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > opts.maxBytes) {
            res.destroy();
            resolve({ status, location, contentType, body: Buffer.concat(chunks).toString('utf8') });
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status, location, contentType, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new GuardError('timeout')));
    req.on('error', reject);
    req.end();
  });
}

export async function guardedGet(rawUrl: string, o: GuardedGetOptions = {}): Promise<GuardedResult> {
  const timeoutMs = o.timeoutMs ?? 5_000;
  const maxBytes = o.maxBytes ?? 1_500_000;
  const maxRedirects = o.maxRedirects ?? 4;
  const lookup = o.lookup ?? systemLookup;
  const request = o.request ?? nodeRequest;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new GuardError('bad_url');
  }
  for (let hop = 0; ; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new GuardError('protocol');
    if (url.port && url.port !== '80' && url.port !== '443') throw new GuardError('port');
    if (url.username || url.password) throw new GuardError('credentials');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addrs = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await lookup(host).catch(() => []);
    if (!addrs.length) throw new GuardError('dns');
    if (addrs.some((a) => isPrivateAddress(a.address))) throw new GuardError('private_address');
    const res = await request(url, addrs[0], { timeoutMs, maxBytes });
    if (res.status >= 300 && res.status < 400 && res.location) {
      const next = new URL(res.location, url);
      if (o.followWhileHost && !o.followWhileHost.test(next.hostname)) {
        return { url: url.toString(), status: res.status, contentType: res.contentType, body: '', location: next.toString() };
      }
      if (hop >= maxRedirects) throw new GuardError('too_many_redirects');
      url = next;
      continue;
    }
    return { url: url.toString(), status: res.status, contentType: res.contentType, body: res.body, location: null };
  }
}

const GOOGLE_HOST = /(^|\.)google\.[a-z.]+$/i;

/** A DataForSEO organic url → the real page address (spike R1); a direct URL is returned as is. */
export async function resolveRankingUrl(url: string, o: GuardedGetOptions = {}): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!GOOGLE_HOST.test(u.hostname)) return u.toString();
  // A plain ?url=https://… (older form) needs no request.
  const plain = u.searchParams.get('url') ?? u.searchParams.get('q');
  if (plain && /^https?:\/\//i.test(plain)) return plain;
  try {
    const r = await guardedGet(url, { ...o, followWhileHost: GOOGLE_HOST, maxRedirects: 4 });
    return r.location;
  } catch {
    return null;
  }
}

/**
 * The page address rebuilt from a breadcrumb that is a whole path: "https://www.homeguide.com ›
 * costs › water-heater-repair-cost" → https://www.homeguide.com/costs/water-heater-repair-cost.
 * Null for display text ("120+ comments · 1 year ago"), a cut path ("… › repair-cost",
 * "roof-leak-repair..."), a host alone, a section ("› Blog": the last segment must look like a slug),
 * or anything that is not a plain path segment.
 *
 * Found in the Phase 7 10-keyword run (27 Nov): for about half the results Google answers the
 * google.com/goto redirect with its "Verifying your request" check (HTTP 200, JavaScript) instead
 * of a 302, so the redirect cannot be followed; the breadcrumb is then the only route to the page.
 */
export function urlFromBreadcrumb(breadcrumb: string | null | undefined): string | null {
  const parts = String(breadcrumb ?? '').split(/\s+›\s+/).map((p) => p.trim());
  if (parts.length < 2) return null;
  let base: URL;
  try {
    base = new URL(parts[0]);
  } catch {
    return null;
  }
  if ((base.protocol !== 'https:' && base.protocol !== 'http:') || base.pathname !== '/' || base.search || base.hash) return null;
  const segs = parts.slice(1);
  if (segs.some((s) => !/^[\p{L}\p{N}._~%+-]+$/u.test(s) || /\.\.|…/.test(s))) return null;
  // The last segment must look like an article slug ("water-heater-repair-cost"): "› Blog" or
  // "› Resources" would rebuild a section page, whose headings are other posts' titles.
  if (!/[-_]/.test(segs[segs.length - 1])) return null;
  return `${base.origin}/${segs.join('/')}`;
}

// ------------------------------------------------------------------ headings

const BOILERPLATE = /^(?:related (?:posts|articles)|recent (?:posts|articles)|leave a (?:reply|comment)|comments?|share(?: this)?|categories|tags|subscribe|newsletter|about (?:us|the author)|follow us|contact(?: us)?|search|menu|navigation|footer|sidebar|you may also like|more from|popular posts|table of contents|in this article|sign up|log in|cookie)/i;

/** The page's h2 and h3 headings, in order: chrome removed, boilerplate skipped, deduplicated. */
export function extractHeadings(html: string, max = 15): string[] {
  const $ = load(html);
  $('script, style, noscript, nav, footer, aside, form, [role="navigation"], [aria-hidden="true"]').remove();
  const scope = $('article').length ? $('article').first() : $('main').length ? $('main').first() : $('body');
  const seen = new Set<string>();
  const out: string[] = [];
  scope.find('h2, h3').each((_, el) => {
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    if (t.length < 3 || t.length > 120 || BOILERPLATE.test(t)) return;
    const k = t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push(t);
  });
  return out.slice(0, max);
}

// ------------------------------------------------------------------ the step

export interface RankingHeadingsResult {
  pages: RankingHeadingsPage[];
  status: 'ok' | 'no_articles' | 'unavailable' | 'disabled';
  used: 'local' | 'national' | 'none';
  /** Per candidate tried: site and what happened (for the log and the tester). */
  /** via: how the real page address was found (the redirect, or rebuilt from the breadcrumb). */
  tried: Array<{ site: string; scope: Scope; result: 'ok' | 'unresolved' | 'fetch_failed' | 'no_headings'; via?: 'redirect' | 'breadcrumb' }>;
  ms: number;
}

export interface RankingHeadingsDeps {
  enabled?: boolean;
  maxPages?: number;
  timeoutMs?: number;
  get?: (url: string) => Promise<GuardedResult>;
  resolve?: (url: string) => Promise<string | null>;
  now?: () => number;
  log?: (line: string) => void;
  runId?: string;
}

export async function collectRankingHeadings(
  local: RankingCandidate[],
  loadNational: () => Promise<RankingCandidate[]>,
  deps: RankingHeadingsDeps = {},
): Promise<RankingHeadingsResult> {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((l: string) => console.log(l));
  const started = now();
  if (deps.enabled === false) return { pages: [], status: 'disabled', used: 'none', tried: [], ms: 0 };
  const maxPages = deps.maxPages ?? 3;
  // 8 s, as for the redirect: a normal article page measured 5.1 s from here (27 Nov).
  const timeoutMs = deps.timeoutMs ?? 8_000;
  const get = deps.get ?? ((u: string) => guardedGet(u, { timeoutMs }));
  const resolve = deps.resolve ?? ((u: string) => resolveRankingUrl(u, { timeoutMs: Math.max(timeoutMs, 8_000) }));

  const chosen = await chooseRankingPages(local, loadNational);
  const tried: RankingHeadingsResult['tried'] = [];
  const pages: RankingHeadingsPage[] = [];
  // Up to maxPages + 2 candidates, fetched in parallel, so one slow or blocked page does not cost a slot.
  const candidates = chosen.pages.slice(0, maxPages + 2);
  const results = await Promise.all(
    candidates.map(async (c) => {
      const resolved = await resolve(c.url).catch(() => null);
      const fromCrumb = resolved ? null : urlFromBreadcrumb(c.breadcrumb);
      const real = resolved ?? fromCrumb;
      const via = resolved ? ('redirect' as const) : ('breadcrumb' as const);
      if (!real) return { c, result: 'unresolved' as const, headings: [] as string[] };
      try {
        const r = await get(real);
        if (r.status !== 200 || !r.body) return { c, result: 'fetch_failed' as const, headings: [], via };
        const headings = extractHeadings(r.body);
        return { c, result: headings.length >= 2 ? ('ok' as const) : ('no_headings' as const), headings, via };
      } catch {
        return { c, result: 'fetch_failed' as const, headings: [], via };
      }
    }),
  );
  for (const r of results) {
    tried.push({ site: r.c.site, scope: r.c.scope, result: r.result, ...('via' in r && r.via ? { via: r.via } : {}) });
    if (r.result === 'ok' && pages.length < maxPages) pages.push({ scope: r.c.scope, headings: r.headings });
  }
  const status: RankingHeadingsResult['status'] = pages.length ? 'ok' : chosen.used === 'none' ? 'no_articles' : 'unavailable';
  const ms = now() - started;
  log(
    `[content-v3] ranking-headings run=${deps.runId ?? '-'} status=${status} used=${chosen.used} local_articles=${chosen.localArticles} ` +
      `pages=${pages.length}/${candidates.length} tried=${tried.map((t) => `${t.site}:${t.result}${t.via === 'breadcrumb' ? '(breadcrumb)' : ''}`).join(',') || '-'} ms=${ms}`,
  );
  return { pages, status, used: chosen.used, tried, ms };
}
