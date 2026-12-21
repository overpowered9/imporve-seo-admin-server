/**
 * US towns with population and coordinates (US Census, free and public domain; built by
 * src/scripts/build-us-places.ts into us-places.data.ts). No provider call, no cost.
 *
 * Used for (docs/KEYWORD_ALGORITHM.md):
 *   - the small-town demand estimate (Nathan's rule): state figure × (service-area population ÷
 *     state population), national when the state has nothing either;
 *   - suggesting towns within N miles of the business city.
 *
 * Names follow the Census ("Tampa", "Brandon", "Boise City"). Google's names sometimes differ
 * ("Boise", "Nashville" for "Nashville-Davidson"), so a name not found as typed is matched to the
 * largest place in the state that starts with it followed by "-", "/" or " City".
 */
import { US_PLACES_TSV, US_POPULATION, US_STATE_POPULATION } from './us-places.data.js';
import { US_STATES, normalizePlace, parseTown } from '../search-data/towns.js';

export interface UsPlace {
  name: string;
  /** USPS code, e.g. "FL". */
  state: string;
  population: number;
  lat: number;
  lon: number;
}

const ABBR_BY_NAME = new Map<string, string>(Object.entries(US_STATES).map(([abbr, name]) => [normalizePlace(name), abbr]));

/** "FL", "fl", "Florida" → "FL"; anything else → null. */
export function stateCode(s: string | null | undefined): string | null {
  const n = normalizePlace(String(s ?? ''));
  if (!n) return null;
  if (n.length === 2 && US_STATES[n.toUpperCase()]) return n.toUpperCase();
  return ABBR_BY_NAME.get(n) ?? null;
}

let index: { byKey: Map<string, UsPlace>; byState: Map<string, UsPlace[]>; all: UsPlace[] } | null = null;

function load() {
  if (index) return index;
  const byKey = new Map<string, UsPlace>();
  const byState = new Map<string, UsPlace[]>();
  const all: UsPlace[] = [];
  for (const line of US_PLACES_TSV.split('\n')) {
    const [name, state, pop, lat, lon] = line.split('\t');
    if (!name || !state) continue;
    const p: UsPlace = { name, state, population: Number(pop), lat: Number(lat), lon: Number(lon) };
    all.push(p);
    const key = `${normalizePlace(name)}|${state}`;
    // Two places of one name in one state (a city and a CDP): the larger one is the one people mean.
    const prev = byKey.get(key);
    if (!prev || p.population > prev.population) byKey.set(key, p);
    const list = byState.get(state) ?? [];
    list.push(p);
    byState.set(state, list);
  }
  index = { byKey, byState, all };
  return index;
}

/**
 * "Tampa, FL" → Tampa. The state comes from the text, else the hint. Without a state, a name found
 * in exactly one state is taken; one found in several is not guessed (null).
 */
export function findPlace(town: string, stateHint?: string | null): UsPlace | null {
  const { byKey, byState, all } = load();
  const parsed = parseTown(String(town ?? ''), stateHint ?? null);
  const want = normalizePlace(parsed.town);
  if (!want) return null;
  const st = stateCode(parsed.state);

  const inState = (code: string): UsPlace | null => {
    const exact = byKey.get(`${want}|${code}`);
    if (exact) return exact;
    // Google's short name for a Census long one: "Boise" → "Boise City", "Nashville" → "Nashville-Davidson".
    const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    const w = plain(parsed.town);
    let best: UsPlace | null = null;
    for (const p of byState.get(code) ?? []) {
      const n = plain(p.name);
      const long = n === `${w} city` || n.startsWith(`${w}-`) || n.startsWith(`${w}/`);
      if (long && (!best || p.population > best.population)) best = p;
    }
    return best;
  };

  if (st) return inState(st);
  const matches = all.filter((p) => normalizePlace(p.name) === want);
  const states = new Set(matches.map((p) => p.state));
  return states.size === 1 ? inState([...states][0]) : null;
}

export function statePopulation(state: string | null | undefined): number | null {
  const code = stateCode(state);
  return code ? (US_STATE_POPULATION[code] ?? null) : null;
}

export function usPopulation(): number {
  return US_POPULATION;
}

export interface AreaPopulation {
  /** People in the towns that were found. */
  population: number;
  found: UsPlace[];
  /** Towns as typed that the Census list does not have. */
  missing: string[];
  /** The state most of the population lives in (USPS), for the state figure. */
  main_state: string | null;
}

/** The people a service area of towns covers. A town listed twice is counted once. */
export function areaPopulation(towns: string[], stateHint?: string | null): AreaPopulation {
  const found: UsPlace[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const t of towns) {
    const p = findPlace(t, stateHint);
    if (!p) {
      missing.push(t);
      continue;
    }
    const key = `${p.name}|${p.state}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(p);
  }
  const byState = new Map<string, number>();
  for (const p of found) byState.set(p.state, (byState.get(p.state) ?? 0) + p.population);
  const main = [...byState.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return { population: found.reduce((s, p) => s + p.population, 0), found, missing, main_state: main };
}

/** Great-circle distance in miles. */
export function milesBetween(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 3958.8;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Towns within `miles` of a place, nearest first (the place itself excluded). For suggesting a
 * service area; the user confirms every town.
 */
export function placesWithin(center: UsPlace, miles: number, opts: { minPopulation?: number; limit?: number } = {}): Array<UsPlace & { miles: number }> {
  const { all } = load();
  const min = opts.minPopulation ?? 0;
  const out: Array<UsPlace & { miles: number }> = [];
  for (const p of all) {
    if (p.population < min || (p.name === center.name && p.state === center.state)) continue;
    // Cheap box test first: a degree of latitude is ~69 miles.
    if (Math.abs(p.lat - center.lat) > miles / 69 + 0.1) continue;
    const d = milesBetween(center, p);
    if (d <= miles) out.push({ ...p, miles: Number(d.toFixed(1)) });
  }
  out.sort((a, b) => a.miles - b.miles || b.population - a.population);
  return out.slice(0, opts.limit ?? 100);
}
