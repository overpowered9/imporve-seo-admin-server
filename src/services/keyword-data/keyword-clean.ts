/**
 * Keyword Finder, step 3 "Clean" (docs/KEYWORD_ALGORITHM.md). Free: no provider call, no cost.
 *
 *   1. Merge variants: the same words in another order or number ("roof repair tampa",
 *      "tampa roof repairs") with the same figures nationally and locally are one search to Google.
 *      One row stays; the others are listed under it.
 *   3. Other places: a search naming a town or state outside the saved service area is dropped.
 *        towns       never drops a saved town; drops every other town, and other states
 *        statewide   drops towns found in none of the saved states, and other states
 *        nationwide  drops hire searches (commercial or transactional) that name any other place
 *      A saved town is never dropped, whatever the kind.
 *      US only, from the Census town list (geo-data/us-places.ts). Elsewhere nothing is dropped.
 *   4. Firm names: a search for one named firm (Labs intent "navigational", or a competitor's name
 *      when one is known) is dropped. It is that firm's customer, not a reader of a blog post.
 *
 * (2, the relevance check, is keyword-relevance.ts.) The seed is never dropped or merged away.
 *
 * Town names that are everyday words ("mobile", "orange", "spring") or brands ("bryant", "lennox")
 * are not taken as a place on their own, only after "in/near/around" or before a state; a word that
 * is in the seed or the business type is never a place either ("mobile home roofing").
 */
import { US_PLACES_TSV } from '../geo-data/us-places.data.js';
import { findPlace } from '../geo-data/us-places.js';
import { US_STATES, normalizePlace, parseTown } from '../search-data/towns.js';
import type { KeywordIntent } from './keyword-data.types.js';

// ---------- 1. Variants ----------

const VARIANT_STOPWORDS = new Set(['a', 'an', 'the', 'for', 'of', 'in', 'to', 'and', 'on', 'at', 'with']);

function singular(w: string): string {
  if (w.length <= 3) return w;
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (/(ches|shes|sses|xes|zes)$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}

/** Same words, any order, singular, small words left out: "Roof Repairs in Tampa" → "repair roof tampa". */
export function variantKey(keyword: string): string {
  return normalizePlace(keyword)
    .split(' ')
    .filter((w) => w && !VARIANT_STOPWORDS.has(w))
    .map(singular)
    .sort()
    .join(' ');
}

export interface VariantFigures {
  national: number | null;
  local: number | null;
}

/**
 * Groups keywords that are one search to Google: the same variant key AND the same figures
 * (national and local). The same words with different figures are kept apart: Google itself
 * counts them separately. The first keyword of a group (the list's order) stays, unless the seed
 * is in it.
 */
export function mergeVariants(
  keywords: string[],
  figures: (keyword: string) => VariantFigures,
  seed?: string | null,
): { kept: string[]; variants: Map<string, string[]> } {
  const groups = new Map<string, string[]>();
  const order: string[] = [];
  for (const k of keywords) {
    const f = figures(k);
    const key = `${variantKey(k)}|${f.national ?? '-'}|${f.local ?? '-'}`;
    const g = groups.get(key);
    if (g) g.push(k);
    else {
      groups.set(key, [k]);
      order.push(key);
    }
  }
  const kept: string[] = [];
  const variants = new Map<string, string[]>();
  for (const key of order) {
    const g = groups.get(key)!;
    const head = seed && g.includes(seed) ? seed : g[0];
    kept.push(head);
    if (g.length > 1) variants.set(head, g.filter((k) => k !== head));
  }
  // The list's order, with each group where its first member was.
  const pos = new Map(keywords.map((k, i) => [k, i]));
  const firstPos = (head: string) => Math.min(pos.get(head)!, ...(variants.get(head) ?? []).map((k) => pos.get(k)!));
  kept.sort((a, b) => firstPos(a) - firstPos(b));
  return { kept, variants };
}

// ---------- 3. Places named in a keyword ----------

/** A multi-word town counts from this many people; a one-word town from SINGLE_WORD_MIN_POPULATION. */
export const PLACE_MIN_POPULATION = 10_000;
export const SINGLE_WORD_MIN_POPULATION = 25_000;
/** Without a state written next to it, a town name means the towns of it with at least this share of the largest one's people. */
export const MEANT_TOWN_SHARE = 0.25;

/**
 * One-word town names (25,000+ people) that are also everyday words, first names or brands in the
 * trades. Taken as a place only after "in/near/around" or before a state.
 */
export const AMBIGUOUS_TOWN_WORDS: ReadonlySet<string> = new Set([
  // everyday words
  'bear', 'bell', 'bend', 'central', 'commerce', 'crystal', 'cypress', 'eagle', 'enterprise', 'fate', 'fountain',
  'golden', 'green', 'highland', 'holiday', 'hurricane', 'imperial', 'independence', 'liberty', 'marina', 'mission',
  'mobile', 'normal', 'orange', 'orchards', 'pace', 'paradise', 'paramount', 'pearl', 'plantation', 'plum',
  'reading', 'savage', 'spring', 'sterling', 'summit', 'sunrise', 'superior', 'surprise', 'temple', 'university',
  'vineyard', 'vista', 'walnut', 'anthem', 'alliance', 'harmony', 'justice', 'joy',
  'lakeside', 'midway', 'redan', 'roy', 'sandy', 'sulphur', 'westlake', 'woodland', 'wildwood',
  'avon', 'cabot', 'cicero', 'eureka', 'lima', 'linda', 'sparks', 'tracy', 'victoria',
  // brands and products in home services
  'bryant', 'lennox', 'york', 'carrier', 'kirkland', 'parker', 'murphy', 'allen', 'mason', 'dover', 'kohler',
  'wright', 'taylor', 'oxford', 'windsor', 'pella', 'anderson', 'marvin', 'franklin', 'warren', 'hamilton',
  'carlisle', 'sherwood', 'hampton', 'jenks', 'troy', 'harvey', 'shirley', 'whitney', 'sherman',
  'walker', 'hoover', 'goodyear', 'casper', 'lincoln', 'moore', 'oakley', 'shelby', 'mustang', 'sienna', 'wilson',
  'winchester', 'revere', 'marshall', 'huntington', 'fargo', 'kent', 'lynn', 'gary',
  'apex', 'buckeye', 'jupiter', 'mentor', 'meridian', 'portage', 'prosper', 'seaside', 'stow', 'zion', 'garland', 'laurel',
  'ontario',
  // also far better known abroad
  'paris', 'rome', 'athens', 'moscow', 'dublin', 'florence', 'venice', 'geneva', 'lebanon', 'aberdeen',
]);

const PREPOSITIONS = new Set(['in', 'near', 'around']);

/**
 * What people type for a Census long name. Listed one by one: a rule ("drop 'city'") would turn
 * Plant City into "plant" and Panama City into "panama".
 */
const SHORT_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'boise city': 'boise',
  'nashville davidson': 'nashville',
  'lexington fayette': 'lexington',
  'louisville jefferson county metro government': 'louisville',
  'augusta richmond county': 'augusta',
  'macon bibb': 'macon',
  'urban honolulu': 'honolulu',
});

/**
 * What people type that is not a Census name: nicknames, boroughs, regions (benchmark, 27 Dec 2026:
 * an Atlanta lawyer's plan kept "personal injury attorney okc", "accident lawyer nyc", "bronx
 * personal injury lawyer"; a Santa Fe yoga plan kept "yoga dc"). Each counts as a big town of its
 * state, and as the town it stands for when that town is the business's own ("atl" for Atlanta).
 * Words with another everyday meaning ("la", "sf", "chi") are left out on purpose.
 */
export const PLACE_NICKNAMES: Readonly<Record<string, { state: string; town: string }>> = Object.freeze({
  nyc: { state: 'NY', town: 'new york' },
  'new york city': { state: 'NY', town: 'new york' },
  manhattan: { state: 'NY', town: 'new york' },
  brooklyn: { state: 'NY', town: 'new york' },
  queens: { state: 'NY', town: 'new york' },
  bronx: { state: 'NY', town: 'new york' },
  'staten island': { state: 'NY', town: 'new york' },
  'long island': { state: 'NY', town: 'new york' },
  okc: { state: 'OK', town: 'oklahoma city' },
  philly: { state: 'PA', town: 'philadelphia' },
  dc: { state: 'DC', town: 'washington' },
  'washington dc': { state: 'DC', town: 'washington' },
  'washington d c': { state: 'DC', town: 'washington' },
  vegas: { state: 'NV', town: 'las vegas' },
  nola: { state: 'LA', town: 'new orleans' },
  atl: { state: 'GA', town: 'atlanta' },
  dfw: { state: 'TX', town: 'dallas' },
  'bay area': { state: 'CA', town: 'san francisco' },
  'silicon valley': { state: 'CA', town: 'san jose' },
  socal: { state: 'CA', town: 'los angeles' },
  norcal: { state: 'CA', town: 'sacramento' },
  slc: { state: 'UT', town: 'salt lake city' },
  'twin cities': { state: 'MN', town: 'minneapolis' },
});

/** Big enough to count on its own (above SINGLE_WORD_MIN_POPULATION) and to outweigh a small namesake ("manhattan", Kansas). */
const NICKNAME_POPULATION = 5_000_000;

interface PlaceIndex {
  /** normalised town name → people in each state that has a town of this name (towns with enough people only). */
  towns: Map<string, { states: Map<string, number>; population: number }>;
  /** normalised state name → USPS. */
  states: Map<string, string>;
  maxTokens: number;
}

let placeIndex: PlaceIndex | null = null;
function loadPlaces(): PlaceIndex {
  if (placeIndex) return placeIndex;
  const towns = new Map<string, { states: Map<string, number>; population: number }>();
  let maxTokens = 1;
  for (const line of US_PLACES_TSV.split('\n')) {
    const [name, state, pop] = line.split('\t');
    const population = Number(pop);
    if (!name || !state || !(population >= PLACE_MIN_POPULATION)) continue;
    const full = normalizePlace(name);
    if (!full) continue;
    for (const n of SHORT_NAMES[full] ? [full, SHORT_NAMES[full]] : [full]) {
      const e = towns.get(n) ?? { states: new Map<string, number>(), population: 0 };
      e.states.set(state, Math.max(e.states.get(state) ?? 0, population));
      e.population = Math.max(e.population, population);
      towns.set(n, e);
      maxTokens = Math.max(maxTokens, n.split(' ').length);
    }
  }
  for (const [n, { state }] of Object.entries(PLACE_NICKNAMES)) {
    const e = towns.get(n) ?? { states: new Map<string, number>(), population: 0 };
    e.states.set(state, NICKNAME_POPULATION);
    e.population = Math.max(e.population, NICKNAME_POPULATION);
    towns.set(n, e);
    maxTokens = Math.max(maxTokens, n.split(' ').length);
  }
  const states = new Map<string, string>(Object.entries(US_STATES).map(([abbr, nm]) => [normalizePlace(nm), abbr]));
  placeIndex = { towns, states, maxTokens: Math.min(maxTokens, 5) };
  return placeIndex;
}

/**
 * Countries and big cities outside the US, as people type them (benchmark, 28 Dec 2026: a widened
 * Austin plan kept "mba admissions consulting india", "uk admissions consulting", "admissions
 * consulting canada"). A search naming one is about somewhere else, exactly like another town.
 * Left out on purpose, for an everyday or US meaning: georgia, jordan, china, turkey, chile, chad,
 * jersey, guinea, panama, england ("new england"), london, melbourne, vancouver, ontario.
 */
export const FOREIGN_PLACES: ReadonlySet<string> = new Set([
  'india', 'pakistan', 'bangladesh', 'sri lanka', 'nepal', 'uk', 'united kingdom', 'britain', 'great britain', 'scotland', 'wales', 'ireland',
  'canada', 'australia', 'new zealand', 'germany', 'france', 'spain', 'italy', 'portugal', 'netherlands', 'belgium', 'switzerland', 'austria',
  'sweden', 'norway', 'denmark', 'finland', 'poland', 'russia', 'ukraine', 'israel', 'uae', 'united arab emirates', 'saudi arabia', 'qatar',
  'egypt', 'nigeria', 'kenya', 'south africa', 'ghana', 'philippines', 'indonesia', 'malaysia', 'singapore', 'thailand', 'vietnam', 'japan',
  'south korea', 'brazil', 'argentina', 'colombia', 'peru', 'mexico', 'dubai', 'toronto', 'sydney', 'mumbai', 'delhi', 'new delhi', 'bangalore',
  'karachi', 'lahore', 'manila',
]);
/** A foreign name followed by one of these is not the place ("canada goose removal"). */
const FOREIGN_NOT_PLACE_AFTER: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  canada: new Set(['goose', 'geese']),
});

export interface PlaceMention {
  /** As normalised in the keyword: "fort myers". */
  text: string;
  /** country: outside the US (FOREIGN_PLACES); states is then empty. */
  kind: 'town' | 'state' | 'country';
  /** USPS codes: the state itself, or every state that has a town of this name (narrowed by a state written next to it). */
  states: string[];
}

/** Every town or state named in a keyword (US). Longest match first; matches never overlap. */
export function placesInKeyword(keyword: string, ignoreWords: ReadonlySet<string> = new Set()): PlaceMention[] {
  const { towns, states, maxTokens } = loadPlaces();
  const tokens = normalizePlace(keyword).split(' ').filter(Boolean);
  const used = new Array<boolean>(tokens.length).fill(false);
  const out: Array<PlaceMention & { at: number; end: number }> = [];

  const stateAt = (i: number): { code: string; len: number } | null => {
    for (const len of [2, 1]) {
      if (i + len > tokens.length) continue;
      const g = tokens.slice(i, i + len).join(' ');
      const full = states.get(g);
      if (full) return { code: full, len };
      if (len === 1 && g.length === 2 && US_STATES[g.toUpperCase()]) return { code: g.toUpperCase(), len: 1 };
    }
    return null;
  };

  for (let n = Math.min(maxTokens, tokens.length); n >= 1; n--) {
    for (let i = 0; i + n <= tokens.length; i++) {
      if (used.slice(i, i + n).some(Boolean)) continue;
      const words = tokens.slice(i, i + n);
      if (words.every((w) => ignoreWords.has(w))) continue;
      const gram = words.join(' ');

      // A state name is the state, even where a town shares it ("washington", "new york").
      const asState = states.get(gram);
      const town = towns.get(gram);
      if (asState) {
        out.push({ text: gram, kind: 'state', states: [asState], at: i, end: i + n });
        used.fill(true, i, i + n);
        continue;
      }
      if (FOREIGN_PLACES.has(gram) && !FOREIGN_NOT_PLACE_AFTER[gram]?.has(tokens[i + n] ?? '')) {
        out.push({ text: gram, kind: 'country', states: [], at: i, end: i + n });
        used.fill(true, i, i + n);
        continue;
      }
      if (!town) continue;
      const before = i > 0 ? tokens[i - 1] : '';
      const after = i + n < tokens.length ? stateAt(i + n) : null;
      const anchored = PREPOSITIONS.has(before) || !!after;
      const plain = n >= 2 ? true : town.population >= SINGLE_WORD_MIN_POPULATION && !AMBIGUOUS_TOWN_WORDS.has(gram);
      if (!anchored && !plain) continue;
      // "springfield il": the state next to it says which one. Without one, a name means its big
      // towns: "dallas" is Dallas, Texas, not Dallas, Georgia (14,000 people).
      const narrowed =
        after && town.states.has(after.code)
          ? [after.code]
          : [...town.states].filter(([, pop]) => pop >= town.population * MEANT_TOWN_SHARE).map(([st]) => st);
      out.push({ text: gram, kind: 'town', states: narrowed.sort(), at: i, end: i + n });
      used.fill(true, i, i + n);
      if (after && town.states.has(after.code)) used.fill(true, i + n, i + n + after.len);
    }
  }

  return out.sort((a, b) => a.at - b.at).map(({ at: _a, end: _e, ...m }) => m);
}

export interface PlaceFilterArea {
  kind: 'towns' | 'statewide' | 'nationwide';
  /** The saved towns as typed ("Tampa, FL"). */
  towns: string[];
  /** USPS codes: the saved states, or for towns the states the towns are in. */
  states: string[];
  /** For "Tampa" with no state written. */
  state_hint?: string | null;
}

export interface PlaceVerdict {
  drop: boolean;
  /** The place that made it drop: "orlando", "texas". */
  place?: string;
}

const HIRE_INTENTS: ReadonlySet<KeywordIntent> = new Set(['commercial', 'transactional']);

/**
 * The "another place" check for one service area. Words in `ignoreWords` (the seed, the business
 * type) are never read as a place.
 */
export function createPlaceFilter(area: PlaceFilterArea, ignoreWords: ReadonlySet<string> = new Set()) {
  const savedStates = new Set(area.states.map((s) => s.toUpperCase()));
  // A saved town in every spelling it may appear in: as typed, and the Census name ("Boise City").
  const savedTowns = new Set<string>();
  for (const t of area.towns) {
    const typed = normalizePlace(parseTown(t).town);
    if (typed) savedTowns.add(typed);
    const p = findPlace(t, area.state_hint ?? null);
    if (p) {
      savedTowns.add(normalizePlace(p.name));
      savedStates.add(p.state);
    }
  }
  // "atl" is Atlanta's own search when Atlanta is saved; "brooklyn" is New York's.
  for (const [n, { state, town }] of Object.entries(PLACE_NICKNAMES)) {
    if (savedTowns.has(town) && savedStates.has(state)) savedTowns.add(n);
  }

  return function check(keyword: string, intent: KeywordIntent | null): PlaceVerdict {
    const mentions = placesInKeyword(keyword, ignoreWords);
    for (const m of mentions) {
      // A saved town is never dropped, whatever the kind (the business city of a nationwide search too).
      if (m.kind === 'town' && savedTowns.has(m.text)) continue;
      if (area.kind === 'nationwide') {
        if (intent && HIRE_INTENTS.has(intent)) return { drop: true, place: m.text };
        continue;
      }
      // Another country is never in a towns or statewide area.
      if (m.kind === 'country') return { drop: true, place: m.text };
      if (m.kind === 'state') {
        if (!savedStates.has(m.states[0])) return { drop: true, place: m.text };
        continue;
      }
      if (area.kind === 'towns') return { drop: true, place: m.text };
      // statewide: a town of this name in one of the saved states is in the area.
      if (!m.states.some((s) => savedStates.has(s))) return { drop: true, place: m.text };
    }
    return { drop: false };
  };
}

// ---------- 4. Firm names ----------

const FIRM_SUFFIXES = /\b(llc|l l c|inc|incorporated|co|company|corp|corporation|ltd|pllc|p l l c|pc|p c|pa|p a|group|services?)\b/g;

/** "Smith Roofing, LLC" → "smith roofing". Names of one short word are not matched: too many false hits. */
export function firmKey(name: string): string {
  const k = normalizePlace(name).replace(FIRM_SUFFIXES, ' ').replace(/\s+/g, ' ').trim();
  return k.length >= 4 && (k.includes(' ') || k.length >= 6) ? k : '';
}

/**
 * Words that say nothing about which firm: a navigational search made only of these, the seed's
 * and the business type's words and place names ("dentist tampa", "best roofer near me") is not a
 * search for one firm, whatever Labs calls it.
 */
export const GENERIC_SEARCH_WORDS: ReadonlySet<string> = new Set([
  'a', 'an', 'the', 'for', 'of', 'in', 'to', 'and', 'on', 'at', 'with', 'my', 'me', 'near', 'nearby', 'around', 'local',
  'best', 'top', 'good', 'great', 'cheap', 'cheapest', 'affordable', 'low', 'cost', 'price', 'prices', 'pricing', 'free',
  'emergency', '24', 'hour', 'hours', '7', 'open', 'now', 'today', 'same', 'day', 'weekend', 'sunday', 'saturday',
  'review', 'reviews', 'rated', 'company', 'companies', 'service', 'services', 'contractor', 'contractors', 'shop', 'store',
  'office', 'offices', 'clinic', 'clinics', 'center', 'centre', 'pro', 'pros', 'professional', 'professionals', 'expert', 'experts',
  'licensed', 'certified', 'insured', 'residential', 'commercial', 'repair', 'repairs', 'install', 'installation', 'replacement',
  'number', 'phone', 'call', 'contact', 'website', 'online', 'appointment', 'quote', 'quotes', 'estimate', 'estimates', 'area',
  'city', 'county', 'downtown', 'north', 'south', 'east', 'west', 'usa', 'us',
]);

/**
 * The firm-name check. A competitor's name in the keyword drops it. Labs' "navigational" drops it
 * only when a word is left that names something (not generic, not the seed's or the business
 * type's, not a place): that word is the firm.
 */
export function createFirmNameFilter(competitorNames: string[] = [], ignoreWords: ReadonlySet<string> = new Set()) {
  const keys = [...new Set(competitorNames.map(firmKey).filter(Boolean))];
  return function check(keyword: string, intent: KeywordIntent | null): { drop: boolean; firm?: string } {
    const norm = normalizePlace(keyword);
    const padded = ` ${norm} `;
    const hit = keys.find((f) => padded.includes(` ${f} `));
    if (hit) return { drop: true, firm: hit };
    if (intent !== 'navigational') return { drop: false };
    const placeWords = new Set(placesInKeyword(keyword, ignoreWords).flatMap((m) => m.text.split(' ')));
    // Trade words ("groomers", "salon", "law firm") and other forms of the seed's own words
    // ("groomers" for "grooming") say what kind of firm, not which one.
    const naming = norm.split(' ').filter((w) => w && !GENERIC_SEARCH_WORDS.has(w) && !TRADE_WORDS.has(w) && !ignoreWords.has(w) && !singularIn(w, ignoreWords) && !stemIn(w, ignoreWords) && !placeWords.has(w) && !US_STATES[w.toUpperCase()]);
    return naming.length ? { drop: true, firm: naming.join(' ') } : { drop: false };
  };
}

/**
 * Words in a firm's name that say what it does, not which firm it is ("Hale Law", "Bay Area
 * Plumbing & Drain"). With GENERIC_SEARCH_WORDS and the seed's own words they are never the part
 * of a name that is matched.
 */
export const TRADE_WORDS: ReadonlySet<string> = new Set([
  // Only words that name a profession or a kind of firm. Ordinary words (dog, home, care, smile)
  // can be the distinctive part of a name ("Top Dog Law"); the seed's and the business type's own
  // words are added per plan (ignoreWords).
  'law', 'laws', 'legal', 'firm', 'firms', 'attorney', 'attorneys', 'lawyer', 'lawyers', 'counsel', 'injury', 'injuries', 'accident',
  'accidents', 'associates', 'partners', 'offices', 'trial', 'dental', 'dentist', 'dentists', 'dentistry', 'orthodontics',
  'orthodontist', 'plumbing', 'plumber', 'plumbers', 'drain', 'drains', 'roofing', 'roofer', 'roofers', 'heating',
  'cooling', 'hvac', 'conditioning', 'electric', 'electrical', 'electrician', 'electricians', 'grooming', 'groomer', 'groomers',
  'salon', 'veterinary', 'solutions', 'systems', 'construction', 'builders', 'remodeling', 'cleaning', 'llc', 'inc',
]);

/** Region words: a name made only of places and these ("Tampa Bay", "Bay Area", "Gulf Coast") names no firm. */
const REGION_WORDS: ReadonlySet<string> = new Set([
  'bay', 'area', 'valley', 'coast', 'gulf', 'metro', 'tri', 'county', 'counties', 'central', 'greater', 'upstate', 'downstate',
  'northern', 'southern', 'eastern', 'western', 'north', 'south', 'east', 'west', 'river', 'lake', 'lakes', 'mountain', 'city',
  'state', 'states', 'regional', 'national', 'american', 'america', 'usa', 'us',
]);

const NAME_CONNECTORS: ReadonlySet<string> = new Set(['and', 'of', 'the']);

/**
 * The part of a firm's name that says which firm it is, as a phrase: "Morgan & Morgan Injury
 * Attorneys" → "morgan and morgan", "Dan Newlin Injury Attorneys" → "dan newlin", "Top Dog Law"
 * → "top dog law", "Law Offices of John Smith" → "john smith".
 *
 * Null (the relevance check judges those searches instead) when:
 *   - nothing in the name is distinctive ("Tampa Plumbing", "Best Dental Care", "Tampa Bay Lawyers");
 *   - one distinctive word only ("Hale Law", "Uber Accident Lawyers", "PetSmart"): keyword-stuffed
 *     names are common, and "uber accident lawyer" is a client of an injury lawyer, not a rival's name.
 * A phrase that starts with "top" or "best" keeps the name's next word ("top dog law"), so it never
 * matches "top dog bite lawyer".
 */
export function firmPhrase(name: string, ignoreWords: ReadonlySet<string> = new Set()): string | null {
  const words = normalizePlace(String(name ?? '').replace(/&/g, ' and ')).replace(FIRM_SUFFIXES, ' ').split(' ').filter(Boolean);
  const plain = (w: string) => TRADE_WORDS.has(w) || ignoreWords.has(w) || singularIn(w, ignoreWords) || NAME_CONNECTORS.has(w) || (GENERIC_SEARCH_WORDS.has(w) && w !== 'top' && w !== 'best');
  let i = 0;
  while (i < words.length && (plain(words[i]) || (words[i] === 'top' || words[i] === 'best') && (i + 1 >= words.length || plain(words[i + 1])))) i += 1;
  const phrase: string[] = [];
  for (; i < words.length; i++) {
    const w = words[i];
    if (NAME_CONNECTORS.has(w) && phrase.length && i + 1 < words.length && !plain(words[i + 1])) { phrase.push(w); continue; }
    if (plain(w)) break;
    phrase.push(w);
  }
  if (!phrase.length) return null;
  const text = phrase.join(' ');
  // A name that is only a place ("Tampa Bay Plumbing") names no firm.
  const placeWords = new Set([text, `in ${text}`].flatMap((t) => placesInKeyword(t, ignoreWords)).flatMap((m) => m.text.split(' ')));
  const isPlace = (w: string) => placeWords.has(w) || !!US_STATES[w.toUpperCase()] || !!stateWordOf(w) || REGION_WORDS.has(w) || NAME_CONNECTORS.has(w);
  if (phrase.every(isPlace)) return null;
  if (phrase.filter((w) => !NAME_CONNECTORS.has(w)).length < 2) return null;
  if (phrase[0] === 'top' || phrase[0] === 'best') return words[i] ? `${text} ${words[i]}` : null;
  return text;
}

/**
 * Searches naming a firm Google shows in this area's map (the business's real competitors).
 * Matched as a whole phrase, so "Top Dog Law" drops "top dog law reviews" but never "dog bite
 * lawyer" or "top dog bite lawyer". Returns the firm phrase that matched, or null.
 */
export function createCompetitorMatcher(firmNames: string[], ignoreWords: ReadonlySet<string> = new Set()) {
  const phrases = [...new Set(firmNames.map((n) => firmPhrase(n, ignoreWords)).filter((p): p is string => !!p))];
  return function match(keyword: string): string | null {
    if (!phrases.length) return null;
    const padded = ` ${normalizePlace(String(keyword ?? '').replace(/&/g, ' and '))} `;
    return phrases.find((p) => padded.includes(` ${p} `)) ?? null;
  };
}

/** A word of a state's name ("florida", "new", "york" are not; "florida" is). */
function stateWordOf(w: string): string | null {
  return Object.values(US_STATES).some((n) => normalizePlace(String(n)) === w) ? w : null;
}

/** "dentists" when "dentist" is ignored. */
/** Another form of one of the words: the same first 5 letters ("groomers" and "grooming"). */
function stemIn(w: string, words: ReadonlySet<string>): boolean {
  if (w.length < 5) return false;
  const stem = w.slice(0, 5);
  return [...words].some((x) => x.length >= 5 && x.slice(0, 5) === stem);
}

function singularIn(w: string, words: ReadonlySet<string>): boolean {
  return words.has(singular(w)) || [...words].some((x) => singular(x) === singular(w));
}

/** The words that are never a place: the seed's and the business type's. */
export function ignoreWordsFor(...texts: Array<string | null | undefined>): Set<string> {
  const out = new Set<string>();
  for (const t of texts) for (const w of normalizePlace(String(t ?? '')).split(' ')) if (w) out.add(w);
  return out;
}
