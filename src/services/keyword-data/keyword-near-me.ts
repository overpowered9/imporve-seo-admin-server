/**
 * Change 4 (Nathan, 23 Nov 2026): "near me" keywords are not post ideas.
 *
 * Google answers searches like "dentist near me" mostly with Maps listings, so a blog post from a
 * small site will not rank for them. The Keyword Finder moves them out of the post ideas into one
 * Google Business Profile tip (the wording lives with the user view, in the plugin).
 *
 * Detection is a configurable word list, matched case-insensitively on whole words: "nearby"
 * matches "dentist nearby" but not "nearbyville"; "closest" matches "closest dentist". The list
 * can be replaced without a deploy through KEYWORD_FINDER_NEAR_ME_TERMS (comma-separated).
 * D9 (map or local pack on the first page) was not approved, so only words are used.
 */

export const NEAR_ME_TERMS_DEFAULT: readonly string[] = Object.freeze([
  'near me',
  'nearby',
  'near by',
  'close to me',
  'around me',
  'open now',
  'closest',
]);

/** KEYWORD_FINDER_NEAR_ME_TERMS="near me, nearby, …" replaces the list; empty or unset keeps the default. */
export function nearMeTermsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = String(env.KEYWORD_FINDER_NEAR_ME_TERMS ?? '').trim();
  if (!raw) return [...NEAR_ME_TERMS_DEFAULT];
  const terms = raw
    .split(',')
    .map((t) => t.replace(/\s+/g, ' ').trim().toLowerCase())
    .filter(Boolean);
  return terms.length ? [...new Set(terms)] : [...NEAR_ME_TERMS_DEFAULT];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** One regex for the whole list. Whole words: a letter or digit may not touch either end of a term. */
export function nearMeMatcher(terms: readonly string[] = NEAR_ME_TERMS_DEFAULT): (keyword: string) => boolean {
  const parts = terms
    .map((t) => String(t).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((t) => t.split(' ').map(escapeRegExp).join('\\s+'));
  if (!parts.length) return () => false;
  const re = new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${parts.join('|')})(?:$|[^\\p{L}\\p{N}])`, 'iu');
  return (keyword: string) => re.test(String(keyword ?? ''));
}

export function isNearMe(keyword: string, terms: readonly string[] = NEAR_ME_TERMS_DEFAULT): boolean {
  return nearMeMatcher(terms)(keyword);
}
