/**
 * The service area a Keyword Finder search runs for (decided 20 Dec 2026, docs/KEYWORD_ALGORITHM.md
 * step 1).
 *
 * A site saves its service area in Business details as one of three kinds, and every search uses it:
 *
 *   towns       one or more towns, the business city first. Volumes come from the first town that
 *               Google's location list knows (the city -> state -> country ladder behind it); the
 *               other towns are part of the area (labels, and later the small-town estimate and the
 *               "another city" filter, which must never drop a saved town).
 *   statewide   one or more states. One Google Ads request per state, figures added up.
 *   nationwide  national figures. An option on each search, never the default.
 *
 * The first-page check runs from the business city when there is one (the first resolved town, for
 * every kind), else from the first state, else nationally.
 *
 * Nothing here spends money: the location list is free and cached (keyword-geo.service.ts).
 */
import type { GeoService, GeoStep } from './keyword-geo.service.js';
import { friendlyLocationName } from './keyword-geo.service.js';
import { normalizePlace, parseTown, stateName } from '../search-data/towns.js';
import { areaPopulation, findPlace, stateCode, statePopulation, usPopulation } from '../geo-data/us-places.js';
import type { AreaEstimateInput } from './keyword-finder.service.js';
import type { PlaceFilterArea } from './keyword-clean.js';

export type ServiceAreaKind = 'towns' | 'statewide' | 'nationwide';

/** Product limits (start values): Business details caps the towns list at the same number. */
export const SERVICE_AREA_LIMITS = Object.freeze({ maxTowns: 25, maxStates: 10 });

export interface ServiceAreaInput {
  kind: ServiceAreaKind;
  /** Business city first. For statewide and nationwide, only the first is used (where to check page one from). */
  towns: string[];
  /** Statewide only: "FL", "Florida". */
  states: string[];
}

export interface ResolvedPlace {
  input: string;
  step: GeoStep | null;
}

export interface ResolvedServiceArea {
  kind: ServiceAreaKind;
  towns: ResolvedPlace[];
  states: ResolvedPlace[];
  /**
   * Where the volumes come from. Empty → national figures. One code → that location with the
   * ladder behind it. Two or more (several states) → one request each, figures added up.
   */
  volume_location_codes: number[];
  /** Where the first-page check runs from. Null → the country. */
  serp_location_code: number | null;
  /** What the user is told the ideas are for, e.g. "Tampa, Florida and 3 more towns". Null → nationwide. */
  label: string | null;
  /** Saved places Google's location list does not know (or cannot tell apart), as the user typed them. */
  not_found: string[];
  /** The main town was asked for and found (towns kind only); null when no town was asked for. */
  main_town_found: boolean | null;
}

/**
 * "Palo Alto, CA" → the Google Ads City row "Palo Alto,California,United States". The state, when
 * given (or hinted), must match; several towns of that name with no state to choose between, or
 * none at all, resolve to null.
 */
export async function resolveSiteLocation(
  geo: GeoService,
  countryIso: string,
  town: string | undefined,
  stateHint?: string,
): Promise<GeoStep | null> {
  const parsed = parseTown(String(town ?? ''), stateHint ?? null);
  if (!parsed.town) return null;
  const want = normalizePlace(parsed.town);
  const state = parsed.state ? normalizePlace(parsed.state) : null;
  const found = await geo.searchLocations(countryIso, parsed.town, 50);
  const candidates = found.filter((l) => {
    const parts = String(l.location_name ?? '').split(',').map((p) => p.trim());
    if (parts.length < 2 || normalizePlace(parts[0]) !== want) return false;
    return !state || (parts.length >= 3 && normalizePlace(parts[parts.length - 2]) === state);
  });
  const cities = candidates.filter((l) => l.location_type === 'City');
  if (cities.length === 1) return cities[0];
  if (candidates.length === 1) return candidates[0];
  return null;
}

/** "FL" / "Florida" → the Google Ads State row "Florida,United States". Null when not exactly one. */
export async function resolveState(geo: GeoService, countryIso: string, input: string): Promise<GeoStep | null> {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  // US abbreviations and names go through the state table; elsewhere the name is taken as typed.
  const name = stateName(raw) ?? raw;
  const want = normalizePlace(name);
  const found = await geo.searchLocations(countryIso, name, 50);
  const states = found.filter((l) => {
    const parts = String(l.location_name ?? '').split(',').map((p) => p.trim());
    return l.location_type === 'State' && parts.length === 2 && normalizePlace(parts[0]) === want;
  });
  return states.length === 1 ? states[0] : null;
}

/** "Florida", "Florida and Georgia", "Florida, Georgia and Texas". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function dedupe(list: string[], max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const v = String(raw ?? '').trim();
    const key = normalizePlace(v);
    if (!v || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(v);
    if (out.length >= max) break;
  }
  return out;
}

export async function resolveServiceArea(
  geo: GeoService,
  countryIso: string,
  area: ServiceAreaInput,
  stateHint?: string,
): Promise<ResolvedServiceArea> {
  // Only the business city matters outside the towns kind, so only it is looked up there.
  const townInputs = dedupe(area.towns ?? [], SERVICE_AREA_LIMITS.maxTowns).slice(0, area.kind === 'towns' ? undefined : 1);
  const stateInputs = area.kind === 'statewide' ? dedupe(area.states ?? [], SERVICE_AREA_LIMITS.maxStates) : [];

  const towns: ResolvedPlace[] = [];
  for (const input of townInputs) towns.push({ input, step: await resolveSiteLocation(geo, countryIso, input, stateHint) });
  const states: ResolvedPlace[] = [];
  for (const input of stateInputs) states.push({ input, step: await resolveState(geo, countryIso, input) });

  const foundTowns = towns.filter((t) => t.step !== null);
  const foundStates = states.filter((s) => s.step !== null);
  const businessCity = foundTowns[0]?.step ?? null;

  let volumeCodes: number[] = [];
  let label: string | null = null;
  if (area.kind === 'towns' && businessCity) {
    volumeCodes = [businessCity.location_code];
    const more = foundTowns.length - 1;
    label = friendlyLocationName(businessCity) + (more > 0 ? ` and ${more} more town${more === 1 ? '' : 's'}` : '');
  } else if (area.kind === 'statewide' && foundStates.length > 0) {
    volumeCodes = foundStates.map((s) => s.step!.location_code);
    label = joinNames(foundStates.map((s) => friendlyLocationName(s.step!)));
  }

  const serp = businessCity?.location_code ?? (area.kind === 'statewide' ? foundStates[0]?.step?.location_code : undefined) ?? null;

  return {
    kind: area.kind,
    towns,
    states,
    volume_location_codes: volumeCodes,
    serp_location_code: serp,
    label,
    // For statewide and nationwide the town is only where page one is checked from: a miss there is
    // not worth telling the user about, it just checks from the state or the country.
    not_found: [
      ...(area.kind === 'towns' ? towns.filter((t) => t.step === null).map((t) => t.input) : []),
      ...states.filter((s) => s.step === null).map((s) => s.input),
    ],
    main_town_found: area.kind === 'towns' && towns.length > 0 ? towns[0].step !== null : null,
  };
}

/** One line for the search log's requested_town column: "Tampa, FL; Brandon, FL" / "statewide: FL; GA" / "nationwide". */
export function describeServiceArea(area: ServiceAreaInput): string {
  if (area.kind === 'statewide') return `statewide: ${(area.states ?? []).join('; ')}`;
  if (area.kind === 'nationwide') return (area.towns ?? []).length ? `nationwide (from ${area.towns[0]})` : 'nationwide';
  return (area.towns ?? []).join('; ');
}

/**
 * The populations Nathan's estimate needs, for a towns service area in the US: every saved town that
 * Google knows (the ones the search covers), counted from the Census list. Null when the estimate
 * does not apply (another kind, another country, no town found in either list).
 */
export function areaEstimateFor(countryIso: string, resolved: ResolvedServiceArea, stateHint?: string): AreaEstimateInput | null {
  if (countryIso.toLowerCase() !== 'us' || resolved.kind !== 'towns' || resolved.volume_location_codes.length !== 1) return null;
  const covered = resolved.towns.filter((t) => t.step !== null);
  if (covered.length === 0) return null;
  const pop = areaPopulation(covered.map((t) => t.input), stateHint);
  if (pop.population <= 0) return null;
  // The state figure is the business city's state (the ladder's parent), so its population divides.
  const city = findPlace(covered[0].input, stateHint);
  const statePop = statePopulation(city?.state ?? pop.main_state);
  if (!statePop) return null;
  return {
    area_population: pop.population,
    other_towns_population: pop.population - (city?.population ?? 0),
    state_population: statePop,
    country_population: usPopulation(),
  };
}

/**
 * The "another place" filter for a saved service area (step 3, keyword-clean.ts). Built from the
 * area as saved, not as Google resolved it: a saved town Google does not know is still the user's
 * town and is never dropped. US only (the town list is the Census one); elsewhere null.
 */
export function placeFilterFor(countryIso: string, area: ServiceAreaInput, stateHint?: string | null): PlaceFilterArea | null {
  if (countryIso.toLowerCase() !== 'us') return null;
  const states = new Set<string>();
  if (area.kind === 'statewide') {
    for (const st of area.states) {
      const code = stateCode(st);
      if (code) states.add(code);
    }
    // Nothing usable to keep the search inside: better no filter than one that drops everything.
    if (states.size === 0) return null;
  }
  const hint = stateCode(stateHint ?? null);
  if (area.kind === 'towns' && hint) states.add(hint);
  return { kind: area.kind, towns: area.towns, states: [...states], state_hint: stateHint ?? null };
}
