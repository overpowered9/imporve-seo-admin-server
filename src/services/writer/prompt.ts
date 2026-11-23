/**
 * PROMPT 4 · Writer (#10) draft 2 — the system prompt texts: canonical items P4.core and R.* read from
 * canonical-prompts.generated.ts (generated from CONTENT_V3_PROMPTS_CANONICAL.md, 23 Nov 2026). No
 * prompt text is typed in this file.
 *
 * WR1 the system prompt is the core followed by the six shared rules blocks in WRITER_BLOCK_ORDER
 * (Q-A, 23 Nov): <rules_no_invention>, <rules_reader_first>, <rules_human_style>, <rules_formatting>,
 * <rules_seo>, <rules_local_seo>. Each block is wrapped in
 * its own tag so the core's references ("the shared rules blocks below this prompt") resolve.
 * The whole system prompt is identical for every article, so it is cached (WR9).
 *
 * Templates (editable in Prompts V3; the in-code text is the fallback and the seed):
 *   core               content_v3_system           (replaces the old article writer)
 *   rules_seo          content_v3_seo_rules        (replaces the three-line SEO rule, #9)
 *   rules_reader_first content_v3_business_context (replaces the business details rule, #8)
 *   rules_no_invention / rules_human_style / rules_local_seo / rules_formatting: new templates.
 */

import { CANONICAL_BLOCKS } from '../content-v3/canonical-prompts.generated.js';

export const WRITER_CORE_V2: string = CANONICAL_BLOCKS['P4.core'].text;

export const RULES_NO_INVENTION_V1: string = CANONICAL_BLOCKS['R.no_invention'].text;

export const RULES_READER_FIRST_V1: string = CANONICAL_BLOCKS['R.reader_first'].text;

export const RULES_HUMAN_STYLE_V1: string = CANONICAL_BLOCKS['R.human_style'].text;

export const RULES_SEO_V1: string = CANONICAL_BLOCKS['R.seo'].text;

export const RULES_LOCAL_SEO_V1: string = CANONICAL_BLOCKS['R.local_seo'].text;

export const RULES_FORMATTING_V1: string = CANONICAL_BLOCKS['R.formatting'].text;

/**
 * Q-A (approved 23 Nov 2026, Nathan to confirm): the shared blocks first, then the two SEO blocks,
 * which the SEO notes place "after the core and the other shared rules". Fixed for every article.
 * Before 23 Nov the order followed the core's own list (C1, 14 Nov):
 *   no_invention, reader_first, human_style, seo, local_seo, formatting
 */
export const WRITER_BLOCK_ORDER = [
  ['rules_no_invention', RULES_NO_INVENTION_V1],
  ['rules_reader_first', RULES_READER_FIRST_V1],
  ['rules_human_style', RULES_HUMAN_STYLE_V1],
  ['rules_formatting', RULES_FORMATTING_V1],
  ['rules_seo', RULES_SEO_V1],
  ['rules_local_seo', RULES_LOCAL_SEO_V1],
] as const;

export type WriterPart = 'core' | (typeof WRITER_BLOCK_ORDER)[number][0];

export const WRITER_PROMPT_DEFS = {
  core: { templateType: 'content_v3_system' as const, displayName: 'Content v3 — Writer core (draft 2)', fallback: WRITER_CORE_V2 },
  rules_no_invention: { templateType: 'content_v3_rules_no_invention' as const, displayName: 'Content v3 — Rules: no invention', fallback: RULES_NO_INVENTION_V1 },
  rules_reader_first: { templateType: 'content_v3_business_context' as const, displayName: 'Content v3 — Rules: reader first (was business details rule)', fallback: RULES_READER_FIRST_V1 },
  rules_human_style: { templateType: 'content_v3_rules_human_style' as const, displayName: 'Content v3 — Rules: human style', fallback: RULES_HUMAN_STYLE_V1 },
  rules_seo: { templateType: 'content_v3_seo_rules' as const, displayName: 'Content v3 — Rules: SEO and AI answers', fallback: RULES_SEO_V1 },
  rules_local_seo: { templateType: 'content_v3_rules_local_seo' as const, displayName: 'Content v3 — Rules: local SEO', fallback: RULES_LOCAL_SEO_V1 },
  rules_formatting: { templateType: 'content_v3_rules_formatting' as const, displayName: 'Content v3 — Rules: formatting', fallback: RULES_FORMATTING_V1 },
} satisfies Record<WriterPart, { templateType: string; displayName: string; fallback: string }>;

/** WR1/WR2: the core, then each shared block in its tag. */
export function buildWriterSystem(parts: Partial<Record<WriterPart, string>> = {}): string {
  const core = parts.core ?? WRITER_CORE_V2;
  const blocks = WRITER_BLOCK_ORDER.map(([name, fallback]) => `<${name}>\n${parts[name] ?? fallback}\n</${name}>`);
  return [core, ...blocks].join('\n\n');
}
