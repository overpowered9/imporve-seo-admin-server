/**
 * D13: the per-site daily counter. Memory store, env parsing, and the Postgres store's fallback.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryFinderUsage, createPostgresFinderUsage, finderSiteDailyLimit, FINDER_SITE_DAILY_LIMIT_DEFAULT } from './keyword-finder-usage.js';

describe('keyword finder usage', () => {
  test('the limit is 5 unless KEYWORD_FINDER_SITE_DAILY_LIMIT is a clean positive integer', () => {
    assert.equal(FINDER_SITE_DAILY_LIMIT_DEFAULT, 5);
    assert.equal(finderSiteDailyLimit({} as NodeJS.ProcessEnv), 5);
    assert.equal(finderSiteDailyLimit({ KEYWORD_FINDER_SITE_DAILY_LIMIT: '12' } as NodeJS.ProcessEnv), 12);
    for (const bad of ['', '0', '-3', '1.5', 'ten']) assert.equal(finderSiteDailyLimit({ KEYWORD_FINDER_SITE_DAILY_LIMIT: bad } as NodeJS.ProcessEnv), 5, bad);
  });

  test('memory: per site, per UTC day, released slots come back', async () => {
    let now = new Date('2026-11-23T23:59:00Z');
    const u = createMemoryFinderUsage(() => now);
    assert.deepEqual(await u.reserve(7, 2), { used: 1, usageDate: '2026-11-23' });
    assert.deepEqual(await u.reserve(7, 2), { used: 2, usageDate: '2026-11-23' });
    assert.equal(await u.reserve(7, 2), null);
    assert.ok(await u.reserve(8, 2), 'another site has its own count');
    await u.release(7, '2026-11-23');
    assert.deepEqual(await u.reserve(7, 2), { used: 2, usageDate: '2026-11-23' });
    now = new Date('2026-11-24T00:00:01Z');
    assert.deepEqual(await u.reserve(7, 2), { used: 1, usageDate: '2026-11-24' }, 'a new UTC day starts at zero');
  });

  test('postgres: a missing table falls back to memory once (logged), so the cap still holds', async () => {
    const logs: string[] = [];
    const db = (() => { throw new Error('relation "keyword_finder_site_usage" does not exist'); }) as never;
    const u = createPostgresFinderUsage(db, (l) => logs.push(l));
    assert.ok(await u.reserve(7, 1));
    assert.equal(await u.reserve(7, 1), null);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /apply migration 028/);
  });
});
