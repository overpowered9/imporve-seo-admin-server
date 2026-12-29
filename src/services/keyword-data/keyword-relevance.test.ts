/**
 * Keyword Finder change 1: the relevance check (keyword-relevance.ts).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  RELEVANCE_SYSTEM_V1, RELEVANCE_SYSTEM_V2, RELEVANCE_SYSTEM_V3, RELEVANCE_SYSTEM_V4, RELEVANCE_SYSTEM_V5, RELEVANCE_SYSTEM_V6, RELEVANCE_DIY_RULE, RELEVANCE_NAMED_FIRM_RULE, RELEVANCE_COMPETITOR_RULE, RELEVANCE_COMPANY_EXCEPTION, RELEVANCE_DATA_TEMPLATE_V1, RELEVANCE_BATCH_SIZE, RELEVANCE_PARALLEL, buildRelevanceUserMessage, checkRelevance,
  createMemoryRelevanceCache, matchAnswer, matchNumbered, parseNumberedAnswer, parseRelevanceAnswer, relevanceCacheKey, relevanceFormat,
  isReadableRelevancePrompt, __resetTemperatureMemory, matchFunnel, parseFunnelAnswer, cacheReason, fromCache, STAGE_WEIGHT, stageWeight, RELEVANCE_UNEDITED_DEFAULTS,
} from './keyword-relevance.js';
import type { ProviderCall } from '../model-call.js';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const CTX = { niche: 'Dental/Orthodontics', business_type: 'Dentist', services: 'Cleanings, fillings, crowns, implants', description: 'Family dental practice in Palo Alto.' };

/** A scripted model: answers each call by a function of the keywords it was sent. */
function scripted(answer: (sent: string[], n: number) => string) {
  const calls: Array<{ system: string; user: string; temperature?: number; sent: string[] }> = [];
  const call: ProviderCall = async ({ system, user, temperature }) => {
    const m = /<keywords>\n([\s\S]*?)\n<\/keywords>/.exec(user);
    const sent = m ? m[1].split('\n').map((l) => l.replace(/^\d+\. /, '')) : [];
    calls.push({ system, user, temperature, sent });
    return { text: answer(sent, calls.length), usage: { input_tokens: 100, output_tokens: 50 }, cost_usd: 0.001 };
  };
  return { call, calls };
}
const judge = (k: string) => !/career|salary|school|website|marketing|software/.test(k);
/** The funnel answer (V6, the default): kept keywords at the bottom; `skip` leaves keywords out of the answer. */
const json = (sent: string[], skip: string[] = []) => {
  const all = sent.map((k, i) => ({ k, n: i + 1 })).filter((x) => !skip.includes(x.k));
  return JSON.stringify({ bottom: all.filter((x) => judge(x.k)).map((x) => x.n), middle: [], top: [], drop: all.filter((x) => !judge(x.k)).map((x) => ({ n: x.n, why: 'not a customer' })) });
};
/** The keep/drop numbered answer (V2 to V5, or an edit of one in the panel). */
const jsonKeep = (sent: string[]) => {
  const all = sent.map((k, i) => ({ k, n: i + 1 }));
  return JSON.stringify({ keep: all.filter((x) => judge(x.k)).map((x) => x.n), drop: all.filter((x) => !judge(x.k)).map((x) => ({ n: x.n, why: 'not a customer' })) });
};
/** The per-keyword answer (V1, or an edit of it in the panel). */
const jsonV1 = (sent: string[]) => JSON.stringify({ results: sent.map((k) => ({ keyword: k, customer_search: judge(k), reason: judge(k) ? 'patient need' : 'not a customer' })) });

describe('prompt and data template', () => {
  test('the approved prompt, stored exactly (pinned hash); the data template as in the brief', () => {
    assert.equal(sha(RELEVANCE_SYSTEM_V1), '3ee2eb189e14ee43730720956187092ba829ef6159bb154ed9fe64830f777d5a');
    assert.ok(!/dentist/i.test(RELEVANCE_SYSTEM_V1), 'no dentist examples, so the dentist rerun is a fair test');
    assert.equal(sha(RELEVANCE_DATA_TEMPLATE_V1).slice(0, 12), '2640e27bd90b');
  });

  test('V2 keeps the approved judging rules word for word; only the answer format differs', () => {
    const cut = RELEVANCE_SYSTEM_V1.indexOf('Return only this JSON');
    assert.ok(cut > 0);
    assert.equal(RELEVANCE_SYSTEM_V2.slice(0, cut), RELEVANCE_SYSTEM_V1.slice(0, cut));
    assert.equal(relevanceFormat(RELEVANCE_SYSTEM_V1), 'per_keyword');
    assert.equal(relevanceFormat(RELEVANCE_SYSTEM_V2), 'numbered');
    assert.ok(isReadableRelevancePrompt(RELEVANCE_SYSTEM_V1) && isReadableRelevancePrompt(RELEVANCE_SYSTEM_V2));
    assert.ok(!isReadableRelevancePrompt('Say yes or no.'), 'an edit that lost the answer format is not used');
  });

  test('V3 is V2 plus the DIY rule, placed before the "false" list so careers stay false', () => {
    assert.equal(RELEVANCE_SYSTEM_V3.replace(`${RELEVANCE_DIY_RULE}\n\n`, ''), RELEVANCE_SYSTEM_V2);
    assert.ok(RELEVANCE_SYSTEM_V3.indexOf(RELEVANCE_DIY_RULE) < RELEVANCE_SYSTEM_V3.indexOf('Answer false when'));
    assert.ok(RELEVANCE_SYSTEM_V3.indexOf('Answer true when') < RELEVANCE_SYSTEM_V3.indexOf(RELEVANCE_DIY_RULE));
    assert.match(RELEVANCE_DIY_RULE, /learning the trade/);
    assert.equal(relevanceFormat(RELEVANCE_SYSTEM_V3), 'numbered');
  });

  test('V4 is V3 plus the named-firm case, inside the "false" list; product brands are still judged as usual', () => {
    assert.equal(RELEVANCE_SYSTEM_V4.replace(`${RELEVANCE_NAMED_FIRM_RULE}\n`, ''), RELEVANCE_SYSTEM_V3);
    const falseAt = RELEVANCE_SYSTEM_V4.indexOf('Answer false when');
    const ruleAt = RELEVANCE_SYSTEM_V4.indexOf(RELEVANCE_NAMED_FIRM_RULE);
    assert.ok(falseAt > 0 && ruleAt > falseAt && ruleAt < RELEVANCE_SYSTEM_V4.indexOf('Judge who is searching'));
    assert.match(RELEVANCE_NAMED_FIRM_RULE, /product or treatment brand/);
    assert.equal(relevanceFormat(RELEVANCE_SYSTEM_V4), 'numbered');
  });

  test('V5 is V3 plus the competitor case in the "false" list and the company paragraph after it', () => {
    assert.equal(RELEVANCE_SYSTEM_V5.replace(`${RELEVANCE_COMPETITOR_RULE}\n`, '').replace(`${RELEVANCE_COMPANY_EXCEPTION}\n\n`, ''), RELEVANCE_SYSTEM_V3);
    const falseAt = RELEVANCE_SYSTEM_V5.indexOf('Answer false when');
    const ruleAt = RELEVANCE_SYSTEM_V5.indexOf(RELEVANCE_COMPETITOR_RULE);
    const exceptionAt = RELEVANCE_SYSTEM_V5.indexOf(RELEVANCE_COMPANY_EXCEPTION);
    assert.ok(falseAt > 0 && ruleAt > falseAt && exceptionAt > ruleAt && exceptionAt < RELEVANCE_SYSTEM_V5.indexOf('Judge who is searching'));
    assert.match(RELEVANCE_COMPETITOR_RULE, /same kind of service/);
    assert.match(RELEVANCE_COMPANY_EXCEPTION, /insurer/);
    assert.equal(relevanceFormat(RELEVANCE_SYSTEM_V5), 'numbered');
  });

  test('numbered message: one number per keyword, its place in the batch; an empty keyword never shifts the rest', () => {
    const u = buildRelevanceUserMessage({ business_type: 'Dentist' }, ['dentist cost', '  ', 'teeth cleaning'], 'numbered');
    assert.equal(u, '<business_type>Dentist</business_type>\n<keywords>\n1. dentist cost\n3. teeth cleaning\n</keywords>\n\nCheck each keyword.');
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

describe('numbered answers', () => {
  const sent = ['dentist cost', 'dentist salary', 'braces age'];

  test('kept and dropped by number; the reason comes with the dropped ones', () => {
    const m = matchNumbered(sent, parseNumberedAnswer('```json\n{"keep":[1,3],"drop":[{"n":2,"why":"  job   seeker "}]}\n```'));
    assert.deepEqual([...m.judged].map(([k, v]) => `${k}|${v.customer_search}|${v.reason}`).sort(), ['braces age|true|', 'dentist cost|true|', 'dentist salary|false|job seeker']);
    assert.deepEqual(m.missing, []);
    assert.deepEqual(m.ignored, []);
  });

  test('a number left out is missing; one outside the list is ignored, never applied to another keyword', () => {
    const m = matchNumbered(sent, parseNumberedAnswer('{"keep":[1,0,4],"drop":[{"n":-1}]}'));
    assert.deepEqual([...m.judged.keys()], ['dentist cost']);
    assert.deepEqual(m.missing, ['dentist salary', 'braces age']);
    assert.deepEqual(m.ignored.sort(), ['#-1', '#0', '#4']);
  });

  test('a number in both lists is a contradiction: not judged, asked again', () => {
    const m = matchNumbered(sent, parseNumberedAnswer('{"keep":[1,2,3],"drop":[{"n":2,"why":"x"}]}'));
    assert.deepEqual(m.missing, ['dentist salary']);
  });

  test('an answer the model takes back and gives again: the last one counts', () => {
    const first = '{"keep": [1], "drop": [{"n": 2, "why": "too vague; actually keep"}]}';
    const second = '{\n  "keep": [1, 2], "drop": []\n}';
    const fence = '~~~'.replaceAll('~', String.fromCharCode(96));
    const text = [fence + 'json', first, fence, '', 'Wait, I need to reconsider #2.', '', fence + 'json', second, fence].join('\n');
    assert.deepEqual(parseNumberedAnswer(text), { keep: [1, 2], drop: [] });
    assert.throws(() => parseNumberedAnswer(first + '\nWait.\n{"keep": [1, 2], "dr'), 'cut short: the answer before it was already taken back');
  });

  test('anything but the two lists of whole numbers is unreadable', () => {
    for (const bad of ['{"keep":["1"],"drop":[]}', '{"keep":[1.5],"drop":[]}', '{"keep":[1]}', '{"results":[]}']) assert.throws(() => parseNumberedAnswer(bad), bad);
  });
});

describe('checkRelevance', () => {
  test('batches of up to 40 at temperature 0; career and B2B searches judged false', async () => {
    const keywords = Array.from({ length: 85 }, (_, i) => (i % 5 === 0 ? `dentist career path ${i}` : `dentist cost ${i}`));
    const s = scripted((sent) => json(sent));
    const r = await checkRelevance(keywords, CTX, { model: 'm', call: s.call, log: () => {} });
    assert.equal(s.calls.length, 3);
    assert.deepEqual(s.calls.map((c) => c.sent.length), [RELEVANCE_BATCH_SIZE, RELEVANCE_BATCH_SIZE, 5]);
    assert.ok(s.calls.every((c) => c.temperature === 0 && c.system === RELEVANCE_SYSTEM_V6));
    assert.equal(r.verdicts.get('dentist career path 0')!.customer_search, false);
    assert.equal(r.verdicts.get('dentist cost 1')!.customer_search, true);
    assert.equal(r.unchecked, 0);
  });

  test('a plan-sized list goes in rounds: never more than RELEVANCE_PARALLEL calls at once, every keyword judged', async () => {
    const keywords = Array.from({ length: 1000 }, (_, i) => `dentist cost ${i}`);
    let inFlight = 0;
    let most = 0;
    const call: ProviderCall = async ({ user }) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      const sent = /<keywords>\n([\s\S]*?)\n<\/keywords>/.exec(user)![1].split('\n').map((l) => l.replace(/^\d+\. /, ''));
      return { text: json(sent), usage: { input_tokens: 1, output_tokens: 1 }, cost_usd: 0.001 };
    };
    const r = await checkRelevance(keywords, CTX, { model: 'm', call, log: () => {} });
    assert.equal(most, RELEVANCE_PARALLEL);
    assert.equal(r.model_calls, 25);
    assert.equal(r.verdicts.size, 1000);
    assert.equal(r.unchecked, 0);
  });

  test('the batches run together, so the wait is the slowest one and not their sum', async () => {
    const keywords = Array.from({ length: 100 }, (_, i) => `dentist cost ${i}`);
    let inFlight = 0;
    let most = 0;
    const call: ProviderCall = async ({ user }) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight -= 1;
      const sent = /<keywords>\n([\s\S]*?)\n<\/keywords>/.exec(user)![1].split('\n').map((l) => l.replace(/^\d+\. /, ''));
      return { text: json(sent), usage: { input_tokens: 1, output_tokens: 1 }, cost_usd: 0.001 };
    };
    const r = await checkRelevance(keywords, CTX, { model: 'm', call, log: () => {} });
    assert.equal(most, 3);
    assert.equal(r.model_calls, 3);
    assert.equal(r.cost_usd, 0.003, 'every batch is counted');
    assert.equal([...r.verdicts.values()].filter((v) => v.customer_search === true).length, 100);
  });

  test('one batch that fails leaves the others judged', async () => {
    const keywords = Array.from({ length: 80 }, (_, i) => `dentist cost ${i}`);
    const s = scripted((sent) => (sent.includes('dentist cost 0') ? 'not json' : json(sent)));
    const r = await checkRelevance(keywords, CTX, { model: 'm', call: s.call, log: () => {}, env: { CONTENT_V3_RETRY_BASE_MS: '0' } });
    assert.equal(r.unchecked, 40);
    assert.equal(r.verdicts.get('dentist cost 41')!.customer_search, true);
    assert.equal(r.verdicts.get('dentist cost 0')!.source, 'unchecked');
  });

  test('missing keywords are asked again once; still missing → unchecked (D3)', async () => {
    const s = scripted((sent, n) => json(sent, n === 1 ? ['b', 'c'] : ['c']));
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
    assert.equal(s.calls[0].temperature, 0);
    assert.ok(s.calls.slice(1).every((c) => c.temperature === undefined), 'at temperature 0 the same question gets the same unreadable answer');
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
    // Services and description count when given; without them the key is the one it always was.
    const bare = { niche: 'Education', business_type: 'Educational Consultant' };
    const full = { ...bare, services: 'application essay help', description: 'Helps high school students.' };
    assert.notEqual(relevanceCacheKey(bare, 'mba admissions consulting', 'v1'), relevanceCacheKey(full, 'mba admissions consulting', 'v1'));
    assert.notEqual(relevanceCacheKey(full, 'x', 'v1'), relevanceCacheKey({ ...full, description: 'Helps MBA applicants.' }, 'x', 'v1'));
    assert.equal(
      relevanceCacheKey(bare, 'x', 'v1'),
      createHash('sha256').update(JSON.stringify(['education', 'educational consultant', 'x', 'v1']), 'utf8').digest('hex'),
      'a business without services or description keeps its saved verdicts',
    );
    const edited = scripted((sent) => jsonKeep(sent));
    await checkRelevance(['dentist cost'], CTX, { model: 'm', call: edited.call, cache, log: () => {}, resolvePrompt: async () => ({ text: `${RELEVANCE_SYSTEM_V2} `, source: 'db', dbVersion: 2 }) });
    assert.equal(edited.calls.length, 1, 'an edited prompt starts a fresh cache');
  });

  test('a prompt edited in the panel that still asks for the per-keyword format works as before', async () => {
    const s = scripted((sent) => jsonV1(sent));
    const r = await checkRelevance(['dentist cost', 'dentist salary'], CTX, { model: 'm', call: s.call, log: () => {}, resolvePrompt: async () => ({ text: `${RELEVANCE_SYSTEM_V1}\nEdited.`, source: 'db', dbVersion: 3 }) });
    assert.deepEqual(s.calls.map((c) => c.user.includes('1. dentist cost')), [false], 'no numbers: that prompt matches by text');
    assert.equal(r.verdicts.get('dentist cost')!.customer_search, true);
    assert.equal(r.verdicts.get('dentist cost')!.reason, 'patient need');
    assert.equal(r.verdicts.get('dentist salary')!.customer_search, false);
  });

  test('without a niche or business type the check does not run (every keyword kept)', async () => {
    const s = scripted((sent) => json(sent));
    const r = await checkRelevance(['a'], { services: 'x' }, { model: 'm', call: s.call, log: () => {} });
    assert.equal(r.ran, false);
    assert.equal(s.calls.length, 0);
  });
});

describe('the funnel (V6)', () => {
  test('V6 is the default; it keeps titles, neighbouring services and old years, and drops only clear non-customers', () => {
    assert.equal(relevanceFormat(RELEVANCE_SYSTEM_V6), 'funnel');
    assert.ok(isReadableRelevancePrompt(RELEVANCE_SYSTEM_V6));
    assert.ok(RELEVANCE_UNEDITED_DEFAULTS.includes(RELEVANCE_SYSTEM_V5), 'a registry copy of V5 is not a choice: V6 is used');
    assert.ok(!RELEVANCE_UNEDITED_DEFAULTS.includes(RELEVANCE_SYSTEM_V6));
    assert.match(RELEVANCE_SYSTEM_V6, /"college admissions counselor".*bottom, not a job seeker/);
    assert.match(RELEVANCE_SYSTEM_V6, /MBA, law school or medical school admissions help/);
    assert.match(RELEVANCE_SYSTEM_V6, /A year in the search .* is not a reason to drop it/);
    assert.match(RELEVANCE_SYSTEM_V6, /When unsure between top and drop, choose top\./);
    assert.ok(RELEVANCE_SYSTEM_V6.includes(RELEVANCE_COMPANY_EXCEPTION));
    assert.ok(!/dentist/i.test(RELEVANCE_SYSTEM_V6), 'no dentist examples, so the dentist tests stay a fair check');
    assert.equal(buildRelevanceUserMessage({ business_type: 'Dentist' }, ['a', 'b'], 'funnel'), '<business_type>Dentist</business_type>\n<keywords>\n1. a\n2. b\n</keywords>\n\nCheck each keyword.');
  });

  test('stages are read by number; a number in two places is asked again; numbers not sent are ignored', () => {
    const sent = ['a', 'b', 'c', 'd', 'e'];
    const m = matchFunnel(sent, parseFunnelAnswer('{"bottom":[1],"middle":[2,4],"top":[3,4],"drop":[{"n":5,"why":"job seeker"},{"n":9,"why":"x"}]}'));
    assert.deepEqual(m.judged.get('a'), { customer_search: true, reason: '', stage: 'bottom' });
    assert.deepEqual(m.judged.get('b'), { customer_search: true, reason: '', stage: 'middle' });
    assert.deepEqual(m.judged.get('c'), { customer_search: true, reason: '', stage: 'top' });
    assert.deepEqual(m.judged.get('e'), { customer_search: false, reason: 'job seeker' });
    assert.deepEqual(m.missing, ['d']);
    assert.deepEqual(m.ignored, ['#9']);
    // A model that answers twice stands by the last answer; an empty stage may be left out.
    const twice = parseFunnelAnswer('{"bottom":[1],"drop":[]} wait {"bottom":[2],"top":[1]}');
    assert.deepEqual(twice, { bottom: [2], middle: [], top: [1], drop: [] });
  });

  test('a stage survives the cache; a stage weight orders, never removes', async () => {
    assert.equal(cacheReason({ customer_search: true, reason: '', stage: 'top' }), 'stage:top');
    assert.equal(cacheReason({ customer_search: false, reason: 'job seeker' }), 'job seeker');
    assert.deepEqual(fromCache({ customer_search: true, reason: 'stage:middle' }), { customer_search: true, reason: '', stage: 'middle' });
    assert.deepEqual(fromCache({ customer_search: true, reason: '' }), { customer_search: true, reason: '' }, 'a keep/drop row has no stage');
    assert.deepEqual(fromCache({ customer_search: false, reason: 'stage:top' }), { customer_search: false, reason: 'stage:top' });
    assert.ok(STAGE_WEIGHT.bottom > STAGE_WEIGHT.middle && STAGE_WEIGHT.middle > STAGE_WEIGHT.top && STAGE_WEIGHT.top > 0);
    assert.equal(stageWeight(undefined), 1, 'a keep/drop verdict counts as before');

    const cache = createMemoryRelevanceCache();
    const s = scripted((sent) => JSON.stringify({ bottom: [1], middle: [2], top: [3], drop: [{ n: 4, why: 'job seeker' }] }));
    const kws = ['admissions counselor', 'mba admissions consulting', 'sat changes 2018', 'admissions counselor salary'];
    const first = await checkRelevance(kws, CTX, { model: 'm', call: s.call, cache, log: () => {} });
    assert.deepEqual(kws.map((k) => first.verdicts.get(k)!.stage ?? null), ['bottom', 'middle', 'top', null]);
    const again = await checkRelevance(kws, CTX, { model: 'm', call: s.call, cache, log: () => {} });
    assert.equal(s.calls.length, 1);
    assert.deepEqual(kws.map((k) => again.verdicts.get(k)!.stage ?? null), ['bottom', 'middle', 'top', null]);
    assert.equal(again.verdicts.get('admissions counselor salary')!.reason, 'job seeker');
    assert.equal(again.verdicts.get('sat changes 2018')!.reason, '', 'the stage marker is never shown as a reason');
  });
});

describe('temperature 0, where the model accepts it', () => {
  test('a model that rejects temperature (400) is asked again without it, once, and remembered', async () => {
    __resetTemperatureMemory();
    const seen: Array<number | undefined> = [];
    const call: ProviderCall = async ({ user, temperature }) => {
      seen.push(temperature);
      if (temperature !== undefined) throw Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"`temperature` is deprecated for this model."}}'), { status: 400 });
      const sent = /<keywords>\n([\s\S]*?)\n<\/keywords>/.exec(user)![1].split('\n').map((l) => l.replace(/^\d+\. /, ''));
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
