/**
 * Changes 2, 3, 4 and 5: the user view built from a Finder result.
 *
 * What is being protected:
 *  1. Only keyword, verdict (exactly "Easy win" / "Possible" / "Skip"), reason, long-tail flag and
 *     can_write per row, plus the tip. No volume, difficulty, intent, score or cost (changes 3, 5).
 *  2. The reasons are the D6 sentences, with no numbers.
 *  3. Order: ideas in the service's order (real volume, then long-tail), Skip rows last (D7).
 *  4. Near-me keywords are in the tip, with the real seed (change 4).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { toUserView, userReason, userVerdict, nearMeExample, USER_REASONS, LONG_TAIL_LABEL } from './keyword-finder-user.js';
import type { FinderItem, FinderResult } from './keyword-finder.service.js';
import { SCORING_DEFAULTS } from './keyword-scoring.js';
import type { GeoStep } from './keyword-geo.service.js';

const PALO_ALTO: GeoStep = { location_code: 1014109, location_name: 'Palo Alto,California,United States', location_type: 'City', parent_code: 21137, depth: 0 };

function row(over: Partial<FinderItem>): FinderItem {
  return {
    keyword: 'k',
    is_seed: false,
    national_volume: 1000,
    local_volume: 100,
    volume_used: 100,
    volume_scope: 'local',
    keyword_difficulty: 20,
    difficulty_reported: 20,
    intent: 'commercial',
    opportunity_score: 30,
    light: 'green',
    light_label: 'Easy win',
    serp: null,
    reason: 'About 100 searches a month in Palo Alto.',
    long_tail: false,
    relevance: { customer_search: true, reason: 'patient need', source: 'model' },
    ...over,
  };
}

const serp = (o: { article_viable?: boolean; ugc_results?: number }) => ({ keyword: 'k', organic_count: 10, shopping_units: o.article_viable === false ? 5 : 0, has_ai_overview: false, ugc_results: o.ugc_results ?? 0, article_viable: o.article_viable ?? true, top: [] });

describe('verdict (D4)', () => {
  test('green → Easy win, yellow and unknown → Possible, red → Skip', () => {
    assert.equal(userVerdict('green'), 'Easy win');
    assert.equal(userVerdict('yellow'), 'Possible');
    assert.equal(userVerdict('unknown'), 'Possible');
    assert.equal(userVerdict('red'), 'Skip');
  });
});

describe('reason (D6)', () => {
  test('each case gets its sentence', () => {
    assert.equal(userReason(row({ light: 'green' })), USER_REASONS.easy_low_competition);
    assert.equal(userReason(row({ light: 'green', serp: serp({ ugc_results: 3 }) })), USER_REASONS.easy_forum);
    assert.equal(userReason(row({ light: 'yellow', keyword_difficulty: 40 })), USER_REASONS.possible_established);
    assert.equal(userReason(row({ light: 'yellow', keyword_difficulty: 10, volume_used: 10 })), USER_REASONS.possible_few_searches);
    assert.equal(userReason(row({ light: 'yellow', keyword_difficulty: null })), USER_REASONS.possible_unknown_difficulty);
    assert.equal(userReason(row({ light: 'unknown', keyword_difficulty: null, volume_used: 10 })), USER_REASONS.possible_unknown_difficulty);
    assert.equal(userReason(row({ light: 'yellow', long_tail: true, volume_used: null, keyword_difficulty: 18 })), USER_REASONS.long_tail);
    assert.equal(userReason(row({ light: 'yellow', long_tail: true, volume_used: null, keyword_difficulty: null })), USER_REASONS.long_tail);
    assert.equal(userReason(row({ light: 'yellow', long_tail: true, volume_used: null, keyword_difficulty: 45 })), USER_REASONS.possible_established);
    assert.equal(userReason(row({ light: 'green', long_tail: true, volume_used: null, serp: serp({ ugc_results: 2 }) })), USER_REASONS.easy_forum);
    assert.equal(userReason(row({ light: 'red', keyword_difficulty: 70 })), USER_REASONS.skip_strong_sites);
    assert.equal(userReason(row({ light: 'red', serp: serp({ article_viable: false }) })), USER_REASONS.skip_products);
    assert.equal(userReason(row({ light: 'red', intent: 'navigational', keyword_difficulty: 20 })), USER_REASONS.skip_brand);
  });

  test('the D6 sentences are exact and carry no numbers or money', () => {
    assert.equal(USER_REASONS.easy_low_competition, 'Few strong pages compete for this, and people here search it.');
    assert.equal(USER_REASONS.easy_forum, 'Forum and social posts fill the first page, so a solid post has room.');
    assert.equal(USER_REASONS.possible_established, 'People search this, but established pages rank for it. A thorough post can compete.');
    assert.equal(USER_REASONS.possible_few_searches, 'Easy to rank for, but few people search it.');
    assert.equal(USER_REASONS.possible_unknown_difficulty, "People search this; how hard it is to rank for isn't known yet.");
    assert.equal(USER_REASONS.long_tail, 'A specific search with little competition: a good fit for a focused post.');
    assert.equal(USER_REASONS.skip_strong_sites, 'Strong sites hold the first page, so a new post is unlikely to rank.');
    assert.equal(USER_REASONS.skip_products, 'Google shows product listings here, so a post is unlikely to rank.');
    for (const s of Object.values(USER_REASONS)) assert.doesNotMatch(s, /\d|\$/);
    assert.equal(LONG_TAIL_LABEL, 'Long-tail: fewer searches, ready to buy');
  });
});

describe('toUserView', () => {
  const result = (items: FinderItem[], nearMe: FinderItem[] = [], level: GeoStep | null = PALO_ALTO): Pick<FinderResult, 'seed' | 'items' | 'near_me' | 'level_used' | 'rules'> => ({
    seed: 'dentist',
    items,
    near_me: nearMe,
    level_used: level,
    rules: SCORING_DEFAULTS as FinderResult['rules'],
  });

  test('sends only the allowed fields: no volume, difficulty, intent, score, cost or admin reason', () => {
    // (Keyword text is chosen so a forbidden word can only come from a field, never from a keyword.)
    const v = toUserView(result([row({ keyword: 'dentist fees' }), row({ keyword: 'dentist sunday', long_tail: true, volume_used: null, light: 'yellow' })], [row({ keyword: 'dentist near me', light: 'yellow' })]));
    assert.deepEqual(Object.keys(v).sort(), ['items', 'place', 'seed', 'tip']);
    for (const i of v.items) assert.deepEqual(Object.keys(i).sort(), ['can_write', 'keyword', 'long_tail', 'reason', 'verdict']);
    assert.deepEqual(Object.keys(v.tip!).sort(), ['example', 'keywords']);
    const json = JSON.stringify(v);
    assert.doesNotMatch(json, /volume|difficulty|intent|score|cost|national|local_|serp|relevance|light|\$|searches a month/i);
    assert.equal(v.place, 'Palo Alto, California');
  });

  test('order: ideas as the service ranked them (long-tail after real volume), Skip rows last without the button (D7)', () => {
    const v = toUserView(result([
      row({ keyword: 'a', light: 'yellow' }),
      row({ keyword: 'b skip', light: 'red', keyword_difficulty: 70 }),
      row({ keyword: 'c', light: 'green' }),
      row({ keyword: 'd long', light: 'yellow', long_tail: true, volume_used: null }),
      row({ keyword: 'e long skip', light: 'red', long_tail: true, volume_used: null, keyword_difficulty: 60 }),
    ]));
    assert.deepEqual(v.items.map((i) => `${i.keyword}:${i.verdict}:${i.can_write}`), ['a:Possible:true', 'c:Easy win:true', 'd long:Possible:true', 'b skip:Skip:false', 'e long skip:Skip:false']);
    assert.deepEqual(v.items.filter((i) => i.long_tail).map((i) => i.keyword), ['d long', 'e long skip']);
  });

  test('near-me keywords become one tip with the real seed (change 4); none → no tip', () => {
    const v = toUserView(result([row({ keyword: 'dentist cost' })], [row({ keyword: 'dentist near me' }), row({ keyword: 'emergency dentist open now' })]));
    assert.deepEqual(v.tip, { example: 'dentist near me', keywords: ['dentist near me', 'emergency dentist open now'] });
    assert.ok(!v.items.some((i) => /near me|open now/.test(i.keyword)));
    assert.equal(toUserView(result([row({})])).tip, null);
    assert.equal(nearMeExample('Dentist  near me'), 'Dentist near me', 'a seed that is already near-me is not doubled');
    assert.equal(nearMeExample('plumber'), 'plumber near me');
  });

  test('a national list has no place', () => {
    assert.equal(toUserView(result([row({})], [], null)).place, null);
  });
});
