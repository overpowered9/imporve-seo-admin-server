/**
 * PROMPT 2 · Research query (#1) — the fixed text, the input builder and the output schema.
 *
 * RESEARCH_INSTRUCTIONS_V1 is canonical item P2.instructions, read from canonical-prompts.generated.ts
 * (generated from CONTENT_V3_PROMPTS_CANONICAL.md; no prompt text is typed here). It is the
 * same for every article. Per-article data goes in `input` only (buildResearchInput), as the doc's
 * "Data, built by code" block lists it; empty tags are left out.
 *
 * RESEARCH_OUTPUT_SCHEMA is the doc's output schema written as JSON Schema: the doc shows its shape
 * as pseudo-JSON ("local" | "state" | …), which is not a sendable schema, so each field becomes the
 * matching JSON Schema type and enum. No limits are added to it; the caps (15 / 10 / 6) are
 * enforced in code (research.service.ts), as the brief asks.
 */
import type { ScopedItem } from '../content-v3-steps/types.js';
import { CANONICAL_BLOCKS } from '../content-v3/canonical-prompts.generated.js';
import { inline, joinBlocks, listTag, scopedItemLines, tag } from '../content-v3-steps/xml.js';

export const RESEARCH_INSTRUCTIONS_V1: string = CANONICAL_BLOCKS['P2.instructions'].text;

export const RESEARCH_PROMPT_DEF = {
  templateType: 'content_v3_research' as const,
  displayName: 'Content v3 — Research query (Perplexity instructions)',
  fallback: RESEARCH_INSTRUCTIONS_V1,
};

export const RESEARCH_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    facts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          claim: { type: 'string' },
          scope: { type: 'string', enum: ['local', 'state', 'national', 'general'] },
          source_ids: { type: 'array', items: { type: 'integer' } },
          conflict: { type: 'boolean' },
          // 4.4 (23 Nov): the fact states the price of the service itself.
          service_price: { type: 'boolean' },
        },
        required: ['claim', 'scope', 'source_ids', 'conflict', 'service_price'],
        additionalProperties: false,
      },
    },
    follow_up_questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          source_ids: { type: 'array', items: { type: 'integer' } },
        },
        required: ['question', 'source_ids'],
        additionalProperties: false,
      },
    },
    local_conditions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          claim: { type: 'string' },
          source_ids: { type: 'array', items: { type: 'integer' } },
        },
        required: ['claim', 'source_ids'],
        additionalProperties: false,
      },
    },
    notes: { type: 'string' },
  },
  required: ['facts', 'follow_up_questions', 'local_conditions', 'notes'],
  additionalProperties: false,
} as const;

export interface ResearchInputData {
  title: string;
  seed_keyword: string;
  language?: string;
  niche?: string;
  featured_service?: string;
  reach?: string;
  target_town?: string;
  /** From the search data lookup; every question keeps its scope. */
  people_also_ask?: ScopedItem[];
}

/** The doc's "Data, built by code (sent as `input`)": tags in order, empty ones left out. */
export function buildResearchInput(d: ResearchInputData): string {
  const data = joinBlocks([
    tag('title', d.title),
    tag('seed_keyword', d.seed_keyword),
    tag('language', d.language),
    tag('niche', d.niche),
    tag('featured_service', d.featured_service),
    tag('reach', d.reach),
    tag('target_town', d.target_town),
    listTag('people_also_ask', scopedItemLines(d.people_also_ask)),
  ]);
  return `${data}\n\nResearch this article.`;
}

// Re-exported for tests that build expectations.
export { inline };
