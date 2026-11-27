import { CANONICAL_PIECES, type CanonicalPieceKey } from '../content-v3/canonical-prompts.generated.js';

/**
 * Blueprint (#5 with #6) text pieces: the canonical keyed pieces, read from
 * canonical-prompts.generated.ts (generated from CONTENT_V3_PROMPTS_CANONICAL.md, 23 Nov 2026). B1: one editable record, content_v3_blueprint_directives, holds every piece
 * under its own key — this object is its fallback and the seed value.
 *
 * Keys: openings (5), length patterns (4), accents (4), closing moves (4), closing formats (2),
 * firmness levels (3), the four article type pieces plus "Cost guide, no figure available", the
 * numbered piece, and (23 Nov) the opening rule added to every opening and the quick answer piece.
 */
/**
 * Code key → canonical keyed piece (CONTENT_V3_PROMPTS_CANONICAL.md, items B.openings,
 * B.length_accents, B.closing, B.types, B.numbered). Q-F (23 Nov 2026): every piece is stored
 * EXACTLY as the canonical keyed text, so its hash matches the canonical table: line pieces keep
 * their "key: " prefix ("reader_situation: Open with …"), type pieces keep their label line.
 * pieceText() strips the "key: " prefix when the blueprint is assembled, so what the Writer receives
 * is unchanged (= canonical item B.example, which shows the pieces without keys).
 */
export const BLUEPRINT_PIECE_CANONICAL_KEYS = Object.freeze({
  reader_situation: 'opening.reader_situation',
  reader_stakes: 'opening.reader_stakes',
  direct_question: 'opening.direct_question',
  contrarian_claim: 'opening.contrarian_claim',
  myth_correction: 'opening.myth_correction',
  front_heavy: 'length.front_heavy',
  back_heavy: 'length.back_heavy',
  anchor: 'length.anchor',
  alternating: 'length.alternating',
  prose_only: 'accent.prose_only',
  one_list: 'accent.one_list',
  one_table: 'accent.one_table',
  one_checklist: 'accent.one_checklist',
  forward_question: 'closing_move.forward_question',
  quiet_close: 'closing_move.quiet_close',
  punch_line: 'closing_move.punch_line',
  next_step: 'closing_move.next_step',
  one_paragraph: 'closing_format.one_paragraph',
  cta_own_line: 'closing_format.cta_own_line',
  soft: 'firmness.soft',
  medium: 'firmness.medium',
  direct: 'firmness.direct',
  cost_guide: 'type.cost_guide',
  cost_guide_no_figure: 'type.cost_guide_no_figure',
  decision_guide: 'type.decision_guide',
  question_guide: 'type.question_guide',
  topic_guide: 'type.topic_guide',
  numbered: 'numbered_titles',
  // Changes of 23 Nov 2026: 6.4 (added to every OPENING) and 6.3 (the quick answer SUMMARY piece).
  opening_rule: 'opening.rule',
  summary_quick_answer: 'summary.quick_answer',
} as const satisfies Record<string, CanonicalPieceKey>);

/**
 * Keys added on 23 Nov 2026. A record stored before them (migration 026, or edited in the panel)
 * lacks them; parseBlueprintPieces() fills them from code instead of discarding the whole record.
 */
export const NOV23_PIECE_KEYS: readonly string[] = ['opening_rule', 'summary_quick_answer'];

export const BLUEPRINT_PIECES_V1: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.entries(BLUEPRINT_PIECE_CANONICAL_KEYS).map(([k, ck]) => [k, CANONICAL_PIECES[ck].text])),
);

/**
 * A piece as the Writer reads it: the canonical "key: " prefix dropped. Accepts a piece with or
 * without the prefix (records edited in the panel before 23 Nov hold the text without it).
 */
export function pieceText(pieces: Readonly<Record<string, string>>, key: string): string {
  const raw = pieces[key] ?? '';
  // The canonical prefix is the last part of the canonical key ("opening.rule" → "rule: "); for the
  // older keys it equals the code key ("reader_situation: ").
  const canonical = (BLUEPRINT_PIECE_CANONICAL_KEYS as Record<string, string>)[key];
  for (const prefix of [`${key}: `, canonical ? `${canonical.split('.').pop()}: ` : null]) {
    if (prefix && raw.startsWith(prefix)) return raw.slice(prefix.length);
  }
  return raw;
}

export const OPENINGS = ['reader_situation', 'reader_stakes', 'direct_question', 'contrarian_claim', 'myth_correction'] as const;
export const LENGTH_PATTERNS = ['front_heavy', 'back_heavy', 'anchor', 'alternating'] as const;
export const ACCENTS = ['prose_only', 'one_list', 'one_table', 'one_checklist'] as const;
export const CLOSING_MOVES = ['forward_question', 'quiet_close', 'punch_line', 'next_step'] as const;
export const CLOSING_FORMATS = ['one_paragraph', 'cta_own_line'] as const;
export const FIRMNESS = ['soft', 'medium', 'direct'] as const;
export const TYPE_PIECE_KEYS = { cost: 'cost_guide', decision: 'decision_guide', question: 'question_guide', topic: 'topic_guide' } as const;

export type Opening = (typeof OPENINGS)[number];
export type LengthPattern = (typeof LENGTH_PATTERNS)[number];
export type Accent = (typeof ACCENTS)[number];
export type ClosingMove = (typeof CLOSING_MOVES)[number];
export type ClosingFormat = (typeof CLOSING_FORMATS)[number];
export type FirmnessLevel = (typeof FIRMNESS)[number];

export const BLUEPRINT_DIRECTIVES_DEF = {
  templateType: 'content_v3_blueprint_directives' as const,
  displayName: 'Content v3 — Blueprint text pieces (JSON, every piece by key)',
  fallback: JSON.stringify(BLUEPRINT_PIECES_V1, null, 2),
};

/**
 * An admin-edited record: every known key must be a non-empty string, else the default is used.
 * The keys added on 23 Nov (NOV23_PIECE_KEYS) are taken from code when the record lacks them.
 */
export function parseBlueprintPieces(raw: string | null | undefined): Record<string, string> | null {
  if (!raw || !raw.trim()) return null;
  try {
    const v = { ...(JSON.parse(raw) as Record<string, unknown>) };
    for (const k of NOV23_PIECE_KEYS) if (typeof v[k] !== 'string' || !(v[k] as string).trim()) v[k] = BLUEPRINT_PIECES_V1[k];
    for (const k of Object.keys(BLUEPRINT_PIECES_V1)) if (typeof v[k] !== 'string' || !(v[k] as string).trim()) return null;
    return v as Record<string, string>;
  } catch {
    return null;
  }
}
