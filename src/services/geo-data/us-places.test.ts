/**
 * The Census town list (us-places.ts). Real data, no network.
 *
 * What is being protected:
 *  1. "Town, ST" finds the town; a name in several states is not guessed without one.
 *  2. Google's short names find the Census long ones ("Boise" → "Boise City").
 *  3. Census-designated places are in (Brandon, FL is a CDP, not a city).
 *  4. Service-area population counts each town once and names the towns it could not find.
 *  5. Radius search: nearest first, within the distance, the centre left out.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { areaPopulation, findPlace, milesBetween, placesWithin, stateCode, statePopulation, usPopulation } from './us-places.js';

describe('findPlace', () => {
  test('"Town, ST", "Town, State", and the state hint', () => {
    assert.equal(findPlace('Tampa, FL')?.state, 'FL');
    assert.equal(findPlace('Tampa, Florida')?.name, 'Tampa');
    assert.equal(findPlace('Tampa', 'FL')?.name, 'Tampa');
    assert.ok((findPlace('Tampa, FL')?.population ?? 0) > 300000);
  });

  test('accents and case do not matter', () => {
    assert.equal(findPlace('espanola, nm')?.name, 'Española');
  });

  test('a census-designated place is a town too', () => {
    assert.ok((findPlace('Brandon, FL')?.population ?? 0) > 50000);
  });

  test("Google's short name finds the Census long one", () => {
    assert.equal(findPlace('Boise, ID')?.name, 'Boise City');
    assert.equal(findPlace('Nashville, TN')?.name, 'Nashville-Davidson');
  });

  test('a name in several states is not guessed without a state; unknown is null', () => {
    assert.equal(findPlace('Springfield'), null);
    assert.equal(findPlace('Atlantis Under The Sea, FL'), null);
    assert.equal(findPlace(''), null);
  });
});

describe('populations', () => {
  test('state and national figures, by code or name', () => {
    assert.equal(stateCode('florida'), 'FL');
    assert.equal(stateCode('fl'), 'FL');
    assert.equal(stateCode('Narnia'), null);
    assert.ok((statePopulation('Florida') ?? 0) > 20_000_000);
    assert.equal(statePopulation('Narnia'), null);
    assert.ok(usPopulation() > 300_000_000);
  });

  test('a service area: each town once, the missing ones named, the main state by population', () => {
    const a = areaPopulation(['Tampa, FL', 'Brandon, FL', 'tampa, fl', 'Atlantis Under The Sea, FL']);
    assert.equal(a.found.length, 2);
    assert.equal(a.population, findPlace('Tampa, FL')!.population + findPlace('Brandon, FL')!.population);
    assert.deepEqual(a.missing, ['Atlantis Under The Sea, FL']);
    assert.equal(a.main_state, 'FL');
  });
});

describe('placesWithin', () => {
  test('nearest first, inside the distance, without the centre', () => {
    const tampa = findPlace('Tampa, FL')!;
    const near = placesWithin(tampa, 15, { minPopulation: 20000 });
    assert.ok(near.length > 0);
    assert.ok(near.every((p) => p.miles <= 15 && !(p.name === 'Tampa' && p.state === 'FL')));
    assert.ok(near.some((p) => p.name === 'Brandon'));
    for (let i = 1; i < near.length; i += 1) assert.ok(near[i - 1].miles <= near[i].miles);
  });

  test('distance is in miles', () => {
    // Tampa to Orlando is about 80 miles as the crow flies.
    const d = milesBetween(findPlace('Tampa, FL')!, findPlace('Orlando, FL')!);
    assert.ok(d > 70 && d < 90, String(d));
  });
});
