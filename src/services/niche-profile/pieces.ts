/**
 * Niche profile (#7) text pieces: canonical keyed pieces proof.standard and proof.regulated (item
 * N.proof), read from canonical-prompts.generated.ts (23 Nov 2026). The type adjustment lines below are
 * settings-table text from the notes, not canonical blocks. Editable in the prompt
 * registry as content_v3_niche_standard_piece / content_v3_niche_regulated_piece; the in-code text
 * is the fallback. The Standard piece keeps its "[watchlist]" placeholder, which code fills in.
 */

import { CANONICAL_PIECES } from '../content-v3/canonical-prompts.generated.js';

export const NICHE_STANDARD_PIECE_V1: string = CANONICAL_PIECES['proof.standard'].text;

export const NICHE_REGULATED_PIECE_V1: string = CANONICAL_PIECES['proof.regulated'].text;

/** Part 3: type adjustments, the table's "Line added" cells word for word. */
export const TYPE_ADJUSTMENT_LINES = Object.freeze({
  cost_money_legal:
    'Replace the price range with how pricing works: fee structures explained, with a sourced range only where one exists. The firm\'s own fees appear only if supplied.',
  cost_health_care: 'Insurance and payment options are required, not optional. Never promise coverage.',
  question_regulated: '"What to do now" always includes when to see a professional. Warning signs come only from sourced material.',
  topic_task_regulated: 'Steps cover preparation and process only, from official or sourced material. No self-treatment or self-representation steps.',
  decision_content_or_shops: 'Compare products or approaches. Choosing a provider applies only when the site offers a service.',
  any_content_or_online_shops:
    'The required local or business element may be a product fact, the author\'s own experience as supplied by the user, or a sourced figure.',
});

export const NICHE_STANDARD_PIECE_DEF = {
  templateType: 'content_v3_niche_standard_piece' as const,
  displayName: 'Content v3 — Niche profile: Standard proof piece',
  fallback: NICHE_STANDARD_PIECE_V1,
};

export const NICHE_REGULATED_PIECE_DEF = {
  templateType: 'content_v3_niche_regulated_piece' as const,
  displayName: 'Content v3 — Niche profile: Regulated proof piece',
  fallback: NICHE_REGULATED_PIECE_V1,
};
