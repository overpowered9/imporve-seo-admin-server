import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCompetitorMatcher,
  createFirmNameFilter,
  firmPhrase,
  createPlaceFilter,
  firmKey,
  ignoreWordsFor,
  mergeVariants,
  placesInKeyword,
  variantKey,
} from './keyword-clean.js';

describe('variants', () => {
  test('same words in another order or number are one key; small words do not count', () => {
    assert.equal(variantKey('Roof Repairs in Tampa'), variantKey('tampa roof repair'));
    assert.equal(variantKey('roofers tampa'), variantKey('tampa roofer'));
    assert.equal(variantKey('batteries for cars'), variantKey('car battery'));
    assert.notEqual(variantKey('roof repair'), variantKey('roof replacement'));
    assert.notEqual(variantKey('roofer near me'), variantKey('roofer'));
  });

  test('merged only when the figures match too; the first stays, unless the seed is in the group', () => {
    const fig: Record<string, { national: number | null; local: number | null }> = {
      'tampa roof repair': { national: 1300, local: 210 },
      'roof repair tampa': { national: 1300, local: 210 },
      'roof repairs tampa': { national: 1300, local: 210 },
      'tampa roofer': { national: 880, local: 170 },
      'roofers tampa': { national: 90, local: 30 }, // same words, other figures: Google counts it apart
    };
    const kws = Object.keys(fig);
    const r = mergeVariants(kws, (k) => fig[k]);
    assert.deepEqual(r.kept, ['tampa roof repair', 'tampa roofer', 'roofers tampa']);
    assert.deepEqual(r.variants.get('tampa roof repair'), ['roof repair tampa', 'roof repairs tampa']);

    const withSeed = mergeVariants(kws, (k) => fig[k], 'roof repair tampa');
    assert.deepEqual(withSeed.kept, ['roof repair tampa', 'tampa roofer', 'roofers tampa']);
    assert.deepEqual(withSeed.variants.get('roof repair tampa'), ['tampa roof repair', 'roof repairs tampa']);
  });
});

describe('places named in a keyword', () => {
  test('towns and states; the longest name wins', () => {
    assert.deepEqual(placesInKeyword('roof repair orlando').map((m) => m.text), ['orlando']);
    assert.deepEqual(placesInKeyword('fort myers roofers').map((m) => m.text), ['fort myers']);
    assert.deepEqual(placesInKeyword('florida roofing license'), [{ text: 'florida', kind: 'state', states: ['FL'] }]);
    assert.equal(placesInKeyword('new york roofers')[0].kind, 'state');
    assert.deepEqual(placesInKeyword('how to fix a leaking roof'), []);
  });

  test('everyday words and brands are a place only after in/near/around or before a state', () => {
    for (const k of ['mobile home roof repair', 'orange mold on wood', 'bryant furnace error codes', 'lennox ac not cooling', 'spring cleaning gutters', 'summit roofing reviews']) {
      assert.deepEqual(placesInKeyword(k), [], k);
    }
    assert.equal(placesInKeyword('roofer in mobile')[0]?.text, 'mobile');
    assert.deepEqual(placesInKeyword('roofer mobile al')[0], { text: 'mobile', kind: 'town', states: ['AL'] });
  });

  test("Google's short names for Census long ones", () => {
    assert.deepEqual(placesInKeyword('roofer boise')[0], { text: 'boise', kind: 'town', states: ['ID'] });
    assert.deepEqual(placesInKeyword('electrician nashville')[0], { text: 'nashville', kind: 'town', states: ['TN'] });
    assert.deepEqual(placesInKeyword('roofer plant city')[0].text, 'plant city');
    assert.deepEqual(placesInKeyword('plant watering service'), [], '"plant" alone is not Plant City');
  });

  test('a state written next to a town says which one', () => {
    assert.deepEqual(placesInKeyword('plumber springfield il')[0].states, ['IL']);
    assert.ok(placesInKeyword('plumber springfield')[0].states.length > 3);
  });

  test("the seed's and the business type's words are never a place", () => {
    assert.deepEqual(placesInKeyword('orlando roofing near me', ignoreWordsFor('orlando roofing')), []);
  });
});

describe('the "another place" filter', () => {
  const tampa = createPlaceFilter({ kind: 'towns', towns: ['Tampa, FL', 'Brandon', 'Riverview'], states: ['FL'], state_hint: 'FL' });

  test('towns: a saved town is never dropped; every other town is, and other states', () => {
    assert.equal(tampa('roof repair tampa', 'commercial').drop, false);
    assert.equal(tampa('roofer brandon fl', 'commercial').drop, false);
    assert.equal(tampa('riverview roof leak', 'informational').drop, false);
    assert.deepEqual(tampa('roof repair orlando', 'commercial'), { drop: true, place: 'orlando' });
    assert.deepEqual(tampa('texas roofing license', 'informational'), { drop: true, place: 'texas' });
    assert.equal(tampa('florida roofing license', 'informational').drop, false, 'the area\'s own state');
    assert.equal(tampa('how much is a new roof', 'commercial').drop, false);
  });

  test('towns: a saved town Google does not know is still the user\'s town', () => {
    const f = createPlaceFilter({ kind: 'towns', towns: ['Seffner, FL'], states: ['FL'] });
    assert.equal(f('roofer in seffner', 'commercial').drop, false);
  });

  test('nicknames and boroughs are places; the saved town keeps its own', () => {
    const atlanta = createPlaceFilter({ kind: 'towns', towns: ['Atlanta, Georgia'], states: [] });
    for (const k of ['personal injury attorney okc', 'accident lawyer nyc', 'bronx personal injury lawyer', 'philly injury lawyer', 'best personal injury lawyer long island', 'queens law firm', 'yoga dc'])
      assert.equal(atlanta(k, 'commercial').drop, true, k);
    assert.equal(atlanta('atl car accident lawyer', 'commercial').drop, false);
    const ny = createPlaceFilter({ kind: 'towns', towns: ['New York, New York'], states: [] });
    assert.equal(ny('personal injury lawyer brooklyn', 'commercial').drop, false);
    assert.deepEqual(placesInKeyword('lawyer manhattan').map((m) => m.states), [['NY']]);
    assert.deepEqual(placesInKeyword('manhattan ks lawyer').map((m) => m.states), [['KS']]);
  });

  test('another country is another place; a name with a US or everyday meaning is not', () => {
    const austin = createPlaceFilter({ kind: 'towns', towns: ['Austin, Texas'], states: [] });
    for (const k of ['mba admissions consulting india', 'uk admissions consulting', 'admissions consulting canada', 'tutor in united arab emirates'])
      assert.equal(austin(k, 'commercial').drop, true, k);
    for (const k of ['canada goose removal', 'fine china repair', 'turkey fryer'])
      assert.equal(austin(k, 'commercial').drop, false, k);
    // A US state is still the state, never the country inside its name.
    assert.deepEqual(placesInKeyword('new mexico tutoring').map((m) => m.kind), ['state']);
    assert.deepEqual(placesInKeyword('georgia tech admissions').map((m) => m.kind), ['state']);
    const nationwide = createPlaceFilter({ kind: 'nationwide', towns: [], states: [] });
    assert.equal(nationwide('bookkeeper india', 'commercial').drop, true, 'a hire search elsewhere');
    assert.equal(nationwide('how bookkeeping works in canada', 'informational').drop, false, 'nationwide keeps questions, as for towns');
    const agency = createPlaceFilter({ kind: 'towns', towns: ['Austin, Texas'], states: [] }, ignoreWordsFor('india travel agency'));
    assert.equal(agency('india travel agency austin', 'commercial').drop, false, "the business's own words");
  });

  test('statewide: towns in the saved states stay, towns elsewhere go', () => {
    const f = createPlaceFilter({ kind: 'statewide', towns: [], states: ['FL', 'GA'] });
    assert.equal(f('roof repair orlando', 'commercial').drop, false);
    assert.equal(f('roof repair savannah', 'commercial').drop, false);
    assert.deepEqual(f('roof repair dallas', 'commercial'), { drop: true, place: 'dallas' });
    assert.equal(f('springfield roofers', 'commercial').drop, true, 'no Springfield in FL or GA');
    const ga = createPlaceFilter({ kind: 'statewide', towns: [], states: ['GA'] });
    assert.equal(ga('roof repair dallas', 'commercial').drop, true, 'a bare "dallas" is Dallas, Texas');
    assert.equal(ga('roof repair dallas ga', 'commercial').drop, false, 'Dallas, Georgia when the state says so');
    assert.equal(f('georgia roofing license', 'informational').drop, false);
    assert.equal(f('alabama roofing license', 'informational').drop, true);
  });

  test('nationwide: only hire searches naming a place go; the business city stays', () => {
    const f = createPlaceFilter({ kind: 'nationwide', towns: ['Tampa, FL'], states: [] });
    assert.equal(f('roof repair dallas', 'commercial').drop, true);
    assert.equal(f('roof repair dallas', 'transactional').drop, true);
    assert.equal(f('why are dallas roofs flat', 'informational').drop, false);
    assert.equal(f('roof repair tampa', 'commercial').drop, false);
    assert.equal(f('roof repair dallas', null).drop, false, 'intent unknown: not dropped');
  });
});

describe('firm names', () => {
  test('a navigational search with a naming word is a firm; one made of generic words is not', () => {
    const ignore = ignoreWordsFor('dentist', 'Dental clinic');
    const f = createFirmNameFilter([], ignore);
    assert.deepEqual(f('aspen dental tampa', 'navigational'), { drop: true, firm: 'aspen' });
    assert.equal(f('dentist tampa', 'navigational').drop, false);
    assert.equal(f('best dentists near me open now', 'navigational').drop, false);
    assert.equal(f('aspen dental tampa', 'commercial').drop, false, 'not navigational, no known competitor');
  });

  test('trade words and other forms of the seed are not a firm name (plan 10: "groomers near me")', () => {
    const f = createFirmNameFilter([], ignoreWordsFor('pet grooming', 'Fitness/Yoga', 'local_service'));
    assert.equal(f('groomers near me', 'navigational').drop, false);
    assert.equal(f('pet groomer near me', 'navigational').drop, false);
    assert.equal(f('law firm near me', 'navigational').drop, false);
    assert.deepEqual(f('petsmart grooming', 'navigational'), { drop: true, firm: 'petsmart' });
    assert.deepEqual(f('petsmart salon near me', 'navigational'), { drop: true, firm: 'petsmart' });
  });

  test('a known competitor drops the keyword whatever the intent', () => {
    const f = createFirmNameFilter(['Smith Roofing, LLC', 'ABC']);
    assert.deepEqual(f('smith roofing reviews', 'commercial'), { drop: true, firm: 'smith roofing' });
    assert.equal(f('abc of roof repair', 'informational').drop, false, 'a name of one short word is not matched');
  });

  test('firmKey drops legal suffixes', () => {
    assert.equal(firmKey('Smith Roofing, LLC'), 'smith roofing');
    assert.equal(firmKey('Bright Smiles Dental Group, P.A.'), 'bright smiles dental');
    assert.equal(firmKey('Joe'), '');
  });
});

describe('competitor names from the map (plans)', () => {
  const law = ignoreWordsFor('accident lawyer', 'Legal (personal injury)', 'Personal injury lawyer');

  test('the distinctive part of a name, as a phrase', () => {
    assert.equal(firmPhrase('Morgan & Morgan Injury and Accident Attorneys', law), 'morgan and morgan');
    assert.equal(firmPhrase('Dan Newlin Injury Attorneys', law), 'dan newlin');
    assert.equal(firmPhrase('Law Offices of John Smith, P.A.', law), 'john smith');
    assert.equal(firmPhrase('Sweet James Accident Attorneys', law), 'sweet james');
    assert.equal(firmPhrase('Top Dog Law', law), 'top dog law', '"top"/"best" keep the next word');
    assert.equal(firmPhrase('Roto-Rooter Plumbing & Water Cleanup', ignoreWordsFor('plumber', 'Plumbing', 'Plumber')), 'roto rooter');
  });

  test('names that are not safe to match leave it to the relevance check', () => {
    for (const n of ['Tampa Bay Accident Lawyers', 'Best Injury Lawyers', 'Florida Injury Lawyers', 'Gulf Coast Injury Law', 'The Law Place'])
      assert.equal(firmPhrase(n, law), null, `${n}: places, regions and trade words name no firm`);
    for (const n of ['Hale Law', 'Uber Accident Lawyers of Tampa', 'Brooks Law Group'])
      assert.equal(firmPhrase(n, law), null, `${n}: one distinctive word (keyword-stuffed names are common)`);
    assert.equal(firmPhrase('Bay Area Plumbing & Drain', ignoreWordsFor('plumber', 'Plumbing', 'Plumber')), null);
  });

  test('matched as a whole phrase: a rival by name is dropped, a customer search that shares a word is not', () => {
    const m = createCompetitorMatcher(['Morgan & Morgan', 'Top Dog Law', 'Dan Newlin Injury Attorneys', 'Uber Accident Lawyers of Tampa', 'Tampa Bay Accident Lawyers'], law);
    assert.equal(m('morgan and morgan complaints'), 'morgan and morgan');
    assert.equal(m('has morgan and morgan ever lost a case'), 'morgan and morgan');
    assert.equal(m('top dog law reviews'), 'top dog law');
    assert.equal(m('dan newlin'), 'dan newlin');
    for (const k of ['dog bite lawyer', 'top dog bite lawyer', 'uber accident lawyer', 'car accident lawyer tampa bay', 'walmart slip and fall settlement', 'best car accident lawyer'])
      assert.equal(m(k), null, k);
    assert.equal(createCompetitorMatcher([], law)('morgan and morgan'), null);
  });
});
