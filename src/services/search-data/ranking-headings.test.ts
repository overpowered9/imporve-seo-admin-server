import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseRankingPages,
  classifyPage,
  collectRankingHeadings,
  extractHeadings,
  guardedGet,
  isPrivateAddress,
  resolveRankingUrl,
  urlFromBreadcrumb,
  GuardError,
  type RankingCandidate,
  type RawResponse,
} from './ranking-headings.js';

const cand = (site: string, title: string, scope: 'local' | 'national' = 'local', url = `https://google.com/goto?url=${site}`): RankingCandidate => ({ site, title, scope, url });
const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];

describe('2.1 ranking headings: which pages', () => {
  test('directories, video, social and shops are never treated as articles', () => {
    assert.equal(classifyPage(cand('yelp.com', 'Yoga Classes in Santa Fe')), 'directory');
    assert.equal(classifyPage(cand('classpass.com', 'Beginner yoga')), 'directory');
    assert.equal(classifyPage(cand('somestudio.com', 'The 10 best yoga studios in Santa Fe')), 'directory', 'a listicle of providers');
    assert.equal(classifyPage(cand('youtube.com', 'Yoga for complete beginners')), 'video');
    assert.equal(classifyPage(cand('reddit.com', 'first yoga class?')), 'social');
    assert.equal(classifyPage(cand('amazon.com', 'yoga mats')), 'shop');
    assert.equal(classifyPage(cand('yogajournal.com', 'Yoga for beginners')), 'article');
    assert.equal(classifyPage(cand('health.clevelandclinic.org', 'Yoga for beginners')), 'article');
  });

  test('3 local article pages → local; otherwise the national pages (loaded only then); none → none', async () => {
    let loaded = 0;
    const national = async () => { loaded++; return [cand('yogajournal.com', 'Yoga for beginners', 'national')]; };
    const three = [cand('a.com', 'A'), cand('b.com', 'B'), cand('c.com', 'C')];
    const r1 = await chooseRankingPages(three, national);
    assert.equal(r1.used, 'local');
    assert.equal(loaded, 0, 'no national call when the local pages are enough');
    const r2 = await chooseRankingPages([cand('yelp.com', 'The 10 best yoga studios in Santa Fe'), cand('a.com', 'A')], national);
    assert.equal(r2.used, 'national');
    assert.equal(r2.localArticles, 1);
    assert.equal(loaded, 1);
    const r3 = await chooseRankingPages([], async () => [cand('youtube.com', 'video', 'national')]);
    assert.equal(r3.used, 'none');
    const r4 = await chooseRankingPages([], async () => { throw new Error('dfs down'); });
    assert.equal(r4.used, 'none', 'a failed national call is no pages, not an error');
  });
});

describe('2.1 ranking headings: the request guard (SSRF)', () => {
  test('private, loopback, link-local, CGNAT, multicast and reserved addresses are refused', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'not-an-ip']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700::6810:85e5']) assert.equal(isPrivateAddress(ip), false, ip);
  });

  test('a host that resolves to a private address is never requested; other protocols and ports are refused', async () => {
    let requested = 0;
    const request = async (): Promise<RawResponse> => { requested++; return { status: 200, location: null, contentType: 'text/html', body: '<h2>x</h2>' }; };
    await assert.rejects(guardedGet('http://internal.example/', { lookup: async () => [{ address: '10.0.0.5', family: 4 }], request }), (e: unknown) => e instanceof GuardError && e.reason === 'private_address');
    await assert.rejects(guardedGet('http://169.254.169.254/latest/meta-data', { request }), (e: unknown) => e instanceof GuardError && e.reason === 'private_address');
    await assert.rejects(guardedGet('file:///etc/passwd', { request }), (e: unknown) => e instanceof GuardError && e.reason === 'protocol');
    await assert.rejects(guardedGet('http://example.com:8080/', { lookup: PUBLIC, request }), (e: unknown) => e instanceof GuardError && e.reason === 'port');
    await assert.rejects(guardedGet('http://user:pw@example.com/', { lookup: PUBLIC, request }), (e: unknown) => e instanceof GuardError && e.reason === 'credentials');
    assert.equal(requested, 0);
  });

  test('every redirect hop is checked again: a public page that redirects inside is refused', async () => {
    const hosts: string[] = [];
    const lookup = async (h: string) => (h === 'evil.example' ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]);
    const request = async (url: URL): Promise<RawResponse> => {
      hosts.push(url.hostname);
      return { status: 302, location: 'http://evil.example/admin', contentType: '', body: '' };
    };
    await assert.rejects(guardedGet('https://nice.example/page', { lookup, request }), (e: unknown) => e instanceof GuardError && e.reason === 'private_address');
    assert.deepEqual(hosts, ['nice.example']);
  });

  test('redirect loops stop', async () => {
    const request = async (): Promise<RawResponse> => ({ status: 301, location: 'https://nice.example/again', contentType: '', body: '' });
    await assert.rejects(guardedGet('https://nice.example/', { lookup: PUBLIC, request, maxRedirects: 3 }), (e: unknown) => e instanceof GuardError && e.reason === 'too_many_redirects');
  });
});

describe('2.1 ranking headings: reaching the real page (spike R1)', () => {
  test('google.com/goto → www.google.com/goto → the real page: the address is read from the last Google hop', async () => {
    const seen: string[] = [];
    const request = async (url: URL): Promise<RawResponse> => {
      seen.push(url.hostname);
      if (url.hostname === 'google.com') return { status: 301, location: `https://www.google.com${url.pathname}${url.search}`, contentType: '', body: '' };
      return { status: 302, location: 'https://www.yogajournal.com/poses/yoga-for-beginners/', contentType: '', body: '' };
    };
    const real = await resolveRankingUrl('https://google.com/goto?url=CAESZwHEIkXX', { lookup: PUBLIC, request });
    assert.equal(real, 'https://www.yogajournal.com/poses/yoga-for-beginners/');
    assert.deepEqual(seen, ['google.com', 'www.google.com'], 'the real page itself is not requested here');
  });

  test('a direct URL needs no request; a plain ?url= is read; a failure is null', async () => {
    assert.equal(await resolveRankingUrl('https://example.com/a'), 'https://example.com/a');
    assert.equal(await resolveRankingUrl('https://www.google.com/url?q=https://example.com/b&sa=U'), 'https://example.com/b');
    const request = async (): Promise<RawResponse> => { throw new GuardError('timeout'); };
    assert.equal(await resolveRankingUrl('https://google.com/goto?url=CAES', { lookup: PUBLIC, request }), null);
  });
});

describe('2.1 ranking headings: the headings', () => {
  test('h2/h3 of the article, in order; nav, footer, aside and boilerplate skipped; duplicates once', () => {
    const html = `<html><body><nav><h2>Menu</h2></nav><article><h1>Yoga for beginners</h1><h2>What to wear</h2><p>x</p><h3>Shoes</h3><h2>What to bring</h2><h2>What to wear</h2><h2>Related posts</h2><h2>Leave a reply</h2></article><aside><h3>Popular posts</h3></aside><footer><h2>Contact us</h2></footer></body></html>`;
    assert.deepEqual(extractHeadings(html), ['What to wear', 'Shoes', 'What to bring']);
  });

  test('collect: up to 3 pages with at least 2 headings each; statuses; one log line', async () => {
    const logs: string[] = [];
    const local = [cand('a.com', 'A'), cand('b.com', 'B'), cand('c.com', 'C'), cand('d.com', 'D')];
    const page = (n: number) => `<article>${Array.from({ length: n }, (_, i) => `<h2>Heading ${i}</h2>`).join('')}</article>`;
    const r = await collectRankingHeadings(local, async () => [], {
      resolve: async (u) => u.replace('https://google.com/goto?url=', 'https://'),
      get: async (u) => ({ url: u, status: u.includes('b.com') ? 403 : 200, contentType: 'text/html', body: u.includes('c.com') ? page(1) : page(3), location: null }),
      log: (l) => logs.push(l),
      runId: 'k1',
    });
    assert.equal(r.status, 'ok');
    assert.equal(r.used, 'local');
    assert.equal(r.pages.length, 2, 'b.com blocked, c.com has one heading');
    assert.deepEqual(r.pages[0], { scope: 'local', headings: ['Heading 0', 'Heading 1', 'Heading 2'] });
    assert.deepEqual(r.tried.map((t) => t.result), ['ok', 'fetch_failed', 'no_headings', 'ok']);
    assert.match(logs[0], /ranking-headings run=k1 status=ok used=local local_articles=4 pages=2\/4/);

    const none = await collectRankingHeadings([cand('yelp.com', 'x')], async () => [cand('youtube.com', 'v', 'national')], { log: () => undefined });
    assert.equal(none.status, 'no_articles');
    const unresolved = await collectRankingHeadings(local.slice(0, 3), async () => [], { resolve: async () => null, log: () => undefined });
    assert.equal(unresolved.status, 'unavailable');
    assert.equal(unresolved.pages.length, 0);
    const off = await collectRankingHeadings(local, async () => [], { enabled: false });
    assert.equal(off.status, 'disabled');
  });

  test("Google's bot check on the redirect: the page address is rebuilt from a whole-path breadcrumb (Phase 7)", async () => {
    assert.equal(urlFromBreadcrumb('https://www.homeguide.com › costs › water-heater-repair-cost'), 'https://www.homeguide.com/costs/water-heater-repair-cost');
    assert.equal(urlFromBreadcrumb('https://www.yelp.com › Active Life'), null, 'display text with a space');
    assert.equal(urlFromBreadcrumb('120+ comments · 1 year ago'), null);
    assert.equal(urlFromBreadcrumb('https://www.example.com › … › repair-cost'), null, 'a cut path');
    assert.equal(urlFromBreadcrumb('https://www.example.com'), null, 'a host alone');
    assert.equal(urlFromBreadcrumb('https://beardedbrothersroofingtx.com › roof-leak-repair...'), null, 'cut with three dots (seen live)');
    assert.equal(urlFromBreadcrumb('https://getroofsmart.com › Blog'), null, 'a section page, not the article (seen live)');
    assert.equal(urlFromBreadcrumb('https://www.elocal.com › resources › roofing › cost-guide'), 'https://www.elocal.com/resources/roofing/cost-guide');
    assert.equal(urlFromBreadcrumb('ftp://x.com › a'), null);
    assert.equal(urlFromBreadcrumb(undefined), null);
    const logs: string[] = [];
    const page = `<article><h2>One</h2><h2>Two</h2></article>`;
    const fetched: string[] = [];
    const r = await collectRankingHeadings(
      [{ ...cand('homeguide.com', 'Cost'), breadcrumb: 'https://www.homeguide.com › costs › water-heater-repair-cost' }, cand('b.com', 'B'), cand('c.com', 'C')],
      async () => [],
      { resolve: async (u) => (u.includes('homeguide') ? null : u.replace('https://google.com/goto?url=', 'https://')), get: async (u) => { fetched.push(u); return { url: u, status: 200, contentType: 'text/html', body: page, location: null }; }, log: (l) => logs.push(l) },
    );
    assert.ok(fetched.includes('https://www.homeguide.com/costs/water-heater-repair-cost'));
    assert.deepEqual(r.tried.map((t) => `${t.site}:${t.result}:${t.via}`), ['homeguide.com:ok:breadcrumb', 'b.com:ok:redirect', 'c.com:ok:redirect']);
    assert.match(logs[0], /homeguide\.com:ok\(breadcrumb\)/);
  });
});
