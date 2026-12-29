/**
 * Which relevance prompt is sent (keyword-relevance.default.ts): the panel's when someone has
 * really edited it, else the one in the code.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../../config/config.js';
import { liveRelevancePrompt, relevanceModel } from './keyword-relevance.default.js';
import { RELEVANCE_SYSTEM_V1, RELEVANCE_SYSTEM_V2, RELEVANCE_SYSTEM_V3, RELEVANCE_SYSTEM_V4, RELEVANCE_SYSTEM_V5, RELEVANCE_SYSTEM_V6 } from './keyword-relevance.js';

const svc = (text: string) => ({ getPromptWithVersion: async () => ({ text, version: 4, versionId: 'x', label: null }) }) as any;
const missing = { getPromptWithVersion: async () => { throw new Error('Template not found'); } } as any;

test('the check has its own model setting; without it, the model it always used', () => {
  assert.equal(relevanceModel({ KEYWORD_RELEVANCE_MODEL: ' claude-haiku-5-5 ' }), 'claude-haiku-5-5');
  assert.equal(relevanceModel({ KEYWORD_RELEVANCE_MODEL: '  ' }), config.anthropicModel);
  assert.equal(relevanceModel({}), config.anthropicModel);
});

describe('liveRelevancePrompt', () => {
  test('an edited prompt from the panel is used, in either answer format', async () => {
    for (const text of [`${RELEVANCE_SYSTEM_V1}\nBe strict.`, `${RELEVANCE_SYSTEM_V2}\nBe strict.`, `${RELEVANCE_SYSTEM_V3}\nBe strict.`, `${RELEVANCE_SYSTEM_V4}\nBe strict.`, `${RELEVANCE_SYSTEM_V5}\nBe strict.`, `${RELEVANCE_SYSTEM_V6}\nBe strict.`]) {
      assert.deepEqual(await liveRelevancePrompt(svc(text)), { text, source: 'db', dbVersion: 4 });
    }
  });

  test('an unedited copy of the old prompt does not hold the check on the old, costlier answer format', async () => {
    const r = await liveRelevancePrompt(svc(`${RELEVANCE_SYSTEM_V1}\n`));
    assert.equal(r.source, 'fallback');
    assert.equal(r.text, RELEVANCE_SYSTEM_V6);
  });

  test('an unedited copy of V2 to V5 does not hold the check back from the funnel (V6)', async () => {
    for (const old of [RELEVANCE_SYSTEM_V2, RELEVANCE_SYSTEM_V3, RELEVANCE_SYSTEM_V4, RELEVANCE_SYSTEM_V5]) {
      assert.deepEqual(await liveRelevancePrompt(svc(old)), { text: RELEVANCE_SYSTEM_V6, source: 'fallback' });
    }
  });

  test('an edit that lost the answer format, or nothing stored: the in-code prompt', async () => {
    for (const s of [svc('Is this keyword good? Yes or no.'), svc(''), missing]) {
      assert.deepEqual(await liveRelevancePrompt(s), { text: RELEVANCE_SYSTEM_V6, source: 'fallback' });
    }
  });
});
