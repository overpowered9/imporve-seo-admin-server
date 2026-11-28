/**
 * The generated canonical file is self-consistent, and every in-code default IS the canonical text
 * (one source: canonical-prompts.generated.ts, generated from CONTENT_V3_PROMPTS_CANONICAL.md).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CANONICAL_BLOCKS, CANONICAL_PIECES } from './canonical-prompts.generated.js';
import { TITLE_SYSTEM_V1, PLANNER_SYSTEM_V1, V3_STEP_PROMPT_DEFS } from '../content-v3-steps/prompts.js';
import { RESEARCH_INSTRUCTIONS_V1 } from '../research/prompt.js';
import { WRITER_CORE_V2, RULES_FORMATTING_V1, RULES_HUMAN_STYLE_V1, RULES_LOCAL_SEO_V1, RULES_NO_INVENTION_V1, RULES_READER_FIRST_V1, RULES_SEO_V1 } from '../writer/prompt.js';
import { NICHE_REGULATED_PIECE_V1, NICHE_STANDARD_PIECE_V1 } from '../niche-profile/pieces.js';
import { CLEANUP_CORE_V1, REPAIR_CORE_V1, RULES_AUDIT_V1 } from '../writer/audit-prompts.js';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

describe('canonical-prompts.generated.ts', () => {
  test('30 blocks and 32 keyed pieces (23 Nov changes applied), every text reproduces its embedded sha256', () => {
    assert.equal(Object.keys(CANONICAL_BLOCKS).length, 30);
    assert.equal(Object.keys(CANONICAL_PIECES).length, 32);
    for (const b of Object.values(CANONICAL_BLOCKS)) assert.equal(sha(b.text), b.sha256, b.id);
    for (const p of Object.values(CANONICAL_PIECES)) assert.equal(sha(p.text), p.sha256, p.key);
  });

  test('the hash rule holds: LF only, no trailing newline, no trailing spaces, straight quotes', () => {
    for (const b of Object.values(CANONICAL_BLOCKS)) {
      assert.ok(!b.text.includes('\r'), `${b.id} CR`);
      assert.ok(!b.text.endsWith('\n'), `${b.id} trailing newline`);
      assert.ok(!/ +$/m.test(b.text), `${b.id} trailing space`);
      assert.ok(!/[‘’“” ​-‍﻿]/.test(b.text), `${b.id} curly quote or invisible character`);
    }
  });

  test('every Exact in-code default is the canonical text (prompts are never typed in code)', () => {
    const pairs: Array<[string, string, string]> = [
      ['P1.system', TITLE_SYSTEM_V1, CANONICAL_BLOCKS['P1.system'].sha256],
      ['P2.instructions', RESEARCH_INSTRUCTIONS_V1, CANONICAL_BLOCKS['P2.instructions'].sha256],
      ['P3.system', PLANNER_SYSTEM_V1, CANONICAL_BLOCKS['P3.system'].sha256],
      ['P4.core', WRITER_CORE_V2, CANONICAL_BLOCKS['P4.core'].sha256],
      ['R.seo', RULES_SEO_V1, CANONICAL_BLOCKS['R.seo'].sha256],
      ['R.local_seo', RULES_LOCAL_SEO_V1, CANONICAL_BLOCKS['R.local_seo'].sha256],
      ['R.no_invention', RULES_NO_INVENTION_V1, CANONICAL_BLOCKS['R.no_invention'].sha256],
      ['R.reader_first', RULES_READER_FIRST_V1, CANONICAL_BLOCKS['R.reader_first'].sha256],
      ['R.human_style', RULES_HUMAN_STYLE_V1, CANONICAL_BLOCKS['R.human_style'].sha256],
      ['R.formatting', RULES_FORMATTING_V1, CANONICAL_BLOCKS['R.formatting'].sha256],
      ['proof.standard', NICHE_STANDARD_PIECE_V1, CANONICAL_PIECES['proof.standard'].sha256],
      ['proof.regulated', NICHE_REGULATED_PIECE_V1, CANONICAL_PIECES['proof.regulated'].sha256],
      ['P5.system', CLEANUP_CORE_V1, CANONICAL_BLOCKS['P5.system'].sha256],
      ['P6.system', REPAIR_CORE_V1, CANONICAL_BLOCKS['P6.system'].sha256],
      ['R.audit', RULES_AUDIT_V1, CANONICAL_BLOCKS['R.audit'].sha256],
    ];
    for (const [id, text, expected] of pairs) assert.equal(sha(text), expected, id);
  });

  test('Q-J: the Planner reads content_v3_intelligence, and its contract marker is in the canonical text', () => {
    assert.equal(V3_STEP_PROMPT_DEFS.planner.templateType, 'content_v3_intelligence');
    assert.ok(PLANNER_SYSTEM_V1.includes(V3_STEP_PROMPT_DEFS.planner.contract));
  });
});
