/**
 * Change 4: "near me" detection. Whole words, case-insensitive, configurable list.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isNearMe, nearMeMatcher, nearMeTermsFromEnv, NEAR_ME_TERMS_DEFAULT } from './keyword-near-me.js';

describe('near-me detection', () => {
  test('the default list is the brief\'s seven terms', () => {
    assert.deepEqual([...NEAR_ME_TERMS_DEFAULT], ['near me', 'nearby', 'near by', 'close to me', 'around me', 'open now', 'closest']);
  });

  test('matches each term, any case, anywhere as whole words', () => {
    for (const k of ['dentist near me', 'Dentist NEAR ME', 'dentists nearby', 'dentist near by', 'dentist close to me', 'dentists around me', 'dentist open now', 'closest dentist', 'near me dentist', 'dentist near  me']) {
      assert.equal(isNearMe(k), true, k);
    }
  });

  test('does not match inside other words or on partial phrases', () => {
    for (const k of ['dentist', 'nearbyville dentist', 'dentist near mercer island', 'dentist in nearmere', 'reopen nowhere', 'closestool', 'dentist close to downtown', 'emergency dentist']) {
      assert.equal(isNearMe(k), false, k);
    }
  });

  test('KEYWORD_FINDER_NEAR_ME_TERMS replaces the list; empty keeps the default', () => {
    assert.deepEqual(nearMeTermsFromEnv({ KEYWORD_FINDER_NEAR_ME_TERMS: ' Near Me , walk-in ,, ' } as NodeJS.ProcessEnv), ['near me', 'walk-in']);
    assert.deepEqual(nearMeTermsFromEnv({} as NodeJS.ProcessEnv), [...NEAR_ME_TERMS_DEFAULT]);
    assert.deepEqual(nearMeTermsFromEnv({ KEYWORD_FINDER_NEAR_ME_TERMS: ' , ' } as NodeJS.ProcessEnv), [...NEAR_ME_TERMS_DEFAULT]);
    const m = nearMeMatcher(['walk-in']);
    assert.equal(m('walk-in dentist'), true);
    assert.equal(m('dentist near me'), false);
    assert.equal(nearMeMatcher([])('dentist near me'), false, 'an empty list turns detection off');
  });
});
