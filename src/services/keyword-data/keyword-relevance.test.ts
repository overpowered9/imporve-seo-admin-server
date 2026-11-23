/**
 * Keyword Finder change 1: the relevance check (keyword-relevance.ts).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  RELEVANCE_SYSTEM_V1, RELEVANCE_DATA_TEMPLATE_V1, RELEVANCE_BATCH_SIZE, buildRelevanceUserMessage, checkRelevance,
  createMemoryRelevanceCache, matchAnswer, parseRelevanceAnswer, relevanceCacheKey, __resetTemperatureMemory,
} from './keyword-relevance.js';
import type { ProviderCall } from '../model-call.js';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const CTX = { niche: 'Dental/Orthodontics', business_type: 'Dentist', services: 'Cleanings, fillings, crowns, implants', description: 'Family dental practice in Palo Alto.' };

/** A scripted model: answers each call by a function of the keywords it was sent. */
function scripted(answer: (sent: string[], n: number) => string) {
  const calls: Array<{ system: string; user: string; temperature?: number; sent: string[] }> = [];
  const call: ProviderCall = async ({ system, user, temperature }) => {
    const m = /<keywords>\n([\s\S]*?)\n<\/keywords>/.exec(user);
    const sent = m ? m[1].split('\n') : [];
    calls.push({ system, user, temperature, sent });
    return { text: answer(sent, calls.length), usage: { input_tokens: 100, output_tokens: 50 }, cost_usd: 0.001 };
  };
  return { call, calls };
}
const judge = (k: string) => !/career|salary|school|website|marketing|software/.test(k);
const json = (sent: string[]) => JSON.stringify({ results: sent.map((k) => ({ keyword: k, customer_search: judge(k), reason: judge(k) ? 'patient need' : 'not a customer' })) });

describe('prompt and data template', () => {
  test('the approved prompt, stored exactly (pinned hash); the data template as in the brief', () => {
    assert.equal(sha(RELEVANCE_SYSTEM_V1), '3ee2eb189e14ee43730720956187092ba829ef6159bb154ed9fe64830f777d5a');
    assert.ok(!/dentist/i.test(RELEVANCE_SYSTEM_V1), 'no dentist examples, so the dentist rerun is a fair test');
    assert.equal(sha(RELEVANCE_DATA_TEMPLATE_V1).slice(0, 12), '2640e27bd90b');
  });

  test('user message: tags in template order, empty ones left out, one keyword per line, task line last', () => {
    const u = buildRelevanceUserMessage(CTX, ['dentist cost', 'dentist <script>']);
    assert.equal(u, '<niche>Dental/Orthodontics</niche>\n<business_type>Dentist</business_type>\n<business_services>Cleanings, fillings, crowns, implants</business_services>\n<business_description>Family dental practice in Palo Alto.</business_description>\n<keywords>\ndentist cost\ndentist &lt;script&gt;\n</keywords>\n\nCheck each keyword.');
    const min = buildRelevanceUserMessage({ business_type: 'Dentist', services: '  ' }, ['a']);
    assert.equal(min, '<business_type>Dentist</business_type>\n<keywords>\na\n</keywords>\n\nCheck each keyword.');
  });
});

describe('parsing and exact matching', () => {
  test('strict JSON; every keyword matched by exact text; extras ignored; duplicates keep the first', () => {
    const a = parseRelevanceAnswer('```json\n{"results":[{"keyword":"dentist cost","customer_search":true,"reason":"price question"},{"keyword":"Dentist Cost","customer_search":false,"reason":"x"},{"keyword":"dentist cost","customer_search":false,"reason":"dup"},{"keyword":"not sent","customer_search":true,"reason":"y"}]}\n```');
    const m = matchAnswer(['dentist cost', 'dentist career path'], a);
    assert.deepEqual([...m.judged.keys()], ['dentist cost']);
    assert.equal(m.judged.get('dentist cost')!.customer_search, true, 'the first answer for a keyword stands');
    assert.deepEqual(m.missing, ['dentist career path']);
    assert.deepEqual(m.ignored.sort(), ['Dentist Cost', 'not sent']);
    assert.throws(() => parseRelevanceAnswer('{"results":[{"keyword":"x","customer_search":"yes"}]}'));
  });
});

describe('checkRelevance', () => {
  test('batches of up to 40 at temperature 0; career and B2B searches judged false', async () => {
    const keywords = Array.from({ length: 85 }, (_, i) => (i % 5 === 0 ? `dentist career path ${i}` : `dentist cost ${i}`));
    const s = scripted((sent) => json(sent));
    const r = await checkRelevance(keywords, CTX, { model: 'm', call: s.call, log: () => {} });
    assert.equal(s.calls.length, 3);
    assert.deepEqual(s.calls.map((c) => c.sent.length), [RELEVANCE_BATCH_SIZE, RELEVANCE_BATCH_SIZE, 5]);
    assert.ok(s.calls.every((c) => c.temperature === 0 && c.system === RELEVANCE_SYSTEM_V1));
    assert.equal(r.verdicts.get('dentist career path 0')!.customer_search, false);
    assert.equal(r.verdicts.get('dentist cost 1')!.customer_search, true);
    assert.equal(r.unchecked, 0);
  });

  test('missing keywords are asked again once; still missing → unchecked (D3)', async () => {
    const s = scripted((sent, n) => (n === 1 ? json(sent.filter((k) => k !== 'b' && k !== 'c')) : json(sent.filter((k) => k !== 'c'))));
    const r = await checkRelevance(['a', 'b', 'c'], CTX, { model: 'm', call: s.call, log: () => {} });
    assert.equal(s.calls.length, 2, 'one batch, one re-ask');
    assert.deepEqual(s.calls[1].sent, ['b', 'c'], 'the re-ask sends only the missing ones');
    assert.equal(r.verdicts.get('b')!.customer_search, true);
    assert.equal(r.verdicts.get('c')!.customer_search, null);
    assert.equal(r.verdicts.get('c')!.source, 'unchecked');
    assert.equal(r.unchecked, 1);
  });

  test('unreadable answers count as failed attempts; a batch that never parses is unchecked, not dropped', async () => {
    const s = scripted(() => 'not json at all');
    const r = await checkRelevance(['a', 'b'], CTX, { model: 'm', call: s.call, log: () => {}, env: { CONTENT_V3_RETRY_BASE_MS: '0' } });
    assert.ok(s.calls.length >= 2);
    assert.ok([...r.verdicts.values()].every((v) => v.customer_search === null && v.source === 'unchecked'));
  });

  test('cached by niche, business type, normalised keyword and prompt version: the second run calls nothing', async () => {
    const cache = createMemoryRelevanceCache();
    const s = scripted((sent) => json(sent));
    await checkRelevance(['dentist cost', 'dentist website design'], CTX, { model: 'm', call: s.call, cache, log: () => {} });
    const again = await checkRelevance(['Dentist  Cost', 'dentist website design'], CTX, { model: 'm', call: s.call, cache, log: () => {} });
    assert.equal(s.calls.length, 1, 'all from the cache');
    assert.equal(again.cached, 2);
    assert.equal(again.verdicts.get('dentist website design')!.source, 'cache');
    assert.equal(again.verdicts.get('dentist website design')!.customer_search, false);
    // A different business, or an edited prompt, does not reuse the judgement.
    assert.notEqual(relevanceCacheKey(CTX, 'x', 'v1'), relevanceCacheKey({ ...CTX, business_type: 'Plumber' }, 'x', 'v1'));
    await checkRelevance(['dentist cost'], CTX, { model: 'm', call: s.call, cache, log: () => {}, resolvePrompt: async () => ({ text: `${RELEVANCE_SYSTEM_V1} `, source: 'db', dbVersion: 2 }) });
    assert.equal(s.calls.length, 2, 'an edited prompt starts a fresh cache');
  });

  test('without a niche or business type the check does not run (every keyword kept)', async () => {
    const s = scripted((sent) => json(sent));
    const r = await checkRelevance(['a'], { services: 'x' }, { model: 'm', call: s.call, log: () => {} });
    assert.equal(r.ran, false);
    assert.equal(s.calls.length, 0);
  });
});

describe('temperature 0, where the model accepts it', () => {
  test('a model that rejects temperature (400) is asked again without it, once, and remembered', async () => {
    __resetTemperatureMemory();
    const seen: Array<number | undefined> = [];
    const call: ProviderCall = async ({ user, temperature }) => {
      seen.push(temperature);
      if (temperature !== undefined) throw Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"`temperature` is deprecated for this model."}}'), { status: 400 });
      const sent = /<keywords>\n([\s\S]*?)\n<\/keywords>/.exec(user)![1].split('\n');
      return { text: json(sent), usage: { input_tokens: 1, output_tokens: 1 } };
    };
    const logs: string[] = [];
    const r1 = await checkRelevance(['dentist cost'], CTX, { model: 'no-temp-model', call, log: (l) => logs.push(l) });
    const r2 = await checkRelevance(['dentist salary'], CTX, { model: 'no-temp-model', call, log: (l) => logs.push(l) });
    assert.equal(r1.verdicts.get('dentist cost')!.customer_search, true);
    assert.equal(r2.verdicts.get('dentist salary')!.customer_search, false);
    assert.deepEqual(seen, [0, undefined, undefined], 'tried with 0 once; then without, and remembered');
    assert.equal(logs.filter((l) => l.includes('does not accept temperature')).length, 1);
  });
});
