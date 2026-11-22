import { CANONICAL_BLOCKS } from '../content-v3/canonical-prompts.generated.js';

/**
 * Fixed system prompts for the Content v3 Title and Planner steps.
 *
 * SOURCE. TITLE_SYSTEM_V1 and PLANNER_SYSTEM_V1 are canonical items P1.system and P3.system, read
 * from canonical-prompts.generated.ts (generated from CONTENT_V3_PROMPTS_CANONICAL.md, the lead's
 * final 25 Oct revision; 23 Nov 2026). No prompt text is typed in this file; the hashes are pinned in
 * prompts.test.ts and canonical-prompts.test.ts.
 *
 * SLOTS (decision Q-J, 23 Nov 2026). The Planner's text goes into content_v3_intelligence, the slot
 * the canonical index names ("Goes into: content_v3_intelligence"). Until 23 Nov it lived in a new
 * template, content_v3_planner, which stays in the model's enum (and in the DB where it was seeded)
 * but is no longer read:
 *   // planner: { templateType: 'content_v3_planner', ... }   (replaced by content_v3_intelligence)
 * The same slot holds the legacy Writer chain's 263-character intelligence prompt on databases that
 * were never updated, so `contract` lets the resolver refuse a stored text that is not a Planner
 * prompt (it falls back to the canonical text and logs once).
 *
 * TWO VERSIONS EACH, AS SEPARATE TEMPLATES. Option B (keyword data) must leave the flag-off
 * behaviour byte-identical, and every system prompt must be identical across requests so the
 * Anthropic prompt cache keeps hitting. So the keyword-data rules are not spliced in per request:
 * V1 is sent when keyword data is not in effect, V2 when it is. Both are DB-tunable templates
 * (content_v3_title / content_v3_title_keyword_data, content_v3_planner /
 * content_v3_planner_keyword_data), seeded by seedV3Prompts, so the old one stays selectable and
 * editable in the panel. Per-article data goes ONLY in the user message.
 *
 * V2 = V1 byte for byte, then ONE appended block (T9/P6, conflict C6): the keyword data contract's
 * rules (TITLE_KEYWORD_DATA_SECTION, PLANNER_KEYWORD_DATA_SECTION) and, for the Planner, one sentence
 * naming the two extra JSON fields. prompts.test.ts proves V2 starts with V1 exactly.
 *
 * The Writer is untouched: see writer-isolation.test.ts.
 */

export const TITLE_SYSTEM_V1: string = CANONICAL_BLOCKS['P1.system'].text;

/** Inserted before BEFORE YOU ANSWER. The four sentences are the contract's wording. */
export const TITLE_KEYWORD_DATA_SECTION = `KEYWORD DATA
- Use keyword_data only to choose between wordings that mean the same thing; prefer the wording with higher search volume.
- Never change the title's angle or topic because of volume.
- Never put numbers from keyword_data in the title.
- All volumes are national; never imply local demand.

`;

/**
 * T9 / P6 (conflict C6, approved 14 Nov): V2 = V1 byte for byte, then ONE appended block — the
 * keyword data contract's rule wording, unchanged. Nothing inside V1 moves or changes.
 */
export const TITLE_SYSTEM_V2_KEYWORD_DATA = `${TITLE_SYSTEM_V1}\n\n${TITLE_KEYWORD_DATA_SECTION.trimEnd()}`;

export const PLANNER_SYSTEM_V1: string = CANONICAL_BLOCKS['P3.system'].text;

/** Inserted after section 6. The rule sentences are the contract's wording. */
export const PLANNER_KEYWORD_DATA_SECTION = `7. KEYWORD DATA AND RECENT POSTS
Only when <keyword_data> or <recent_posts> is given.
- Questions come only from People Also Ask, related searches and research. Never create a question from keyword_data.
- Rank questions by substance first; use search volume only to break ties between equally useful questions.
- Never drop a substantive question because its volume is low or missing.
- If the article's main question duplicates a post in recent_posts, set overlap to that post_id and give a one-sentence reason; otherwise set overlap to null.
- demand_notes: at most one sentence on how search demand affected the ranking, or null.

`;

/** The tail of the V1 OUTPUT line, and what V2 replaces it with. */
export const PLANNER_OUTPUT_V1_TAIL = "\"regulated_reason\": \"one line, or empty\"}";
export const PLANNER_OUTPUT_V2_TAIL = "\"regulated_reason\": \"one line, or empty\", \"demand_notes\": \"one sentence, or null\", \"overlap\": {\"post_id\": the post_id from recent_posts, \"reason\": \"one sentence\"} or null}";

/**
 * The ONLY new wording (C6): V1's OUTPUT line is left as it is, so the appended block names the two
 * extra JSON fields the keyword data contract adds.
 */
export const PLANNER_KEYWORD_DATA_JSON_SENTENCE =
  'When this section applies, add two fields to the JSON above: "demand_notes": "one sentence, or null", and "overlap": {"post_id": the post_id from recent_posts, "reason": "one sentence"} or null.';

/** P6 (C6): V2 = V1 byte for byte, then the appended block: the contract's rules + the sentence above. */
export const PLANNER_SYSTEM_V2_KEYWORD_DATA = `${PLANNER_SYSTEM_V1}\n\n${PLANNER_KEYWORD_DATA_SECTION.trimEnd()}\n${PLANNER_KEYWORD_DATA_JSON_SENTENCE}`;

/** DB-tunable templates for the steps. Same shape as V3_PROMPT_DEFS so seedV3Prompts can seed them. */
export const V3_STEP_PROMPT_DEFS = {
  title: {
    templateType: 'content_v3_title' as const,
    displayName: 'Content v3 — Title step (v1)',
    fallback: TITLE_SYSTEM_V1,
  },
  titleKeywordData: {
    templateType: 'content_v3_title_keyword_data' as const,
    displayName: 'Content v3 — Title step (v2, keyword data)',
    fallback: TITLE_SYSTEM_V2_KEYWORD_DATA,
  },
  planner: {
    templateType: 'content_v3_intelligence' as const,
    displayName: 'Content v3 — Planner step (v1)',
    fallback: PLANNER_SYSTEM_V1,
    /** A stored text without this is not a Planner prompt (legacy chain text): use the fallback. */
    contract: '"article_type": "cost" or "decision" or "question" or "topic"',
  },
  plannerKeywordData: {
    templateType: 'content_v3_planner_keyword_data' as const,
    displayName: 'Content v3 — Planner step (v2, keyword data)',
    fallback: PLANNER_SYSTEM_V2_KEYWORD_DATA,
  },
};

export type V3StepPromptDef = (typeof V3_STEP_PROMPT_DEFS)[keyof typeof V3_STEP_PROMPT_DEFS];

export interface ResolvedStepPrompt {
  text: string;
  source: 'db' | 'fallback';
  templateType: string;
  displayName: string;
  /** The active DB version number when source is 'db'. */
  dbVersion?: number | null;
}

/** How a step gets its system prompt. The live resolver reads the DB's active version; tests inject one. */
export type StepPromptResolver = (def: V3StepPromptDef) => Promise<ResolvedStepPrompt>;

export const fallbackStepPromptResolver: StepPromptResolver = async (def) => ({
  text: def.fallback,
  source: 'fallback',
  templateType: def.templateType,
  displayName: def.displayName,
});
